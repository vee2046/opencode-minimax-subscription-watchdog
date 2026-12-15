/**
 * opencode-quota-watchdog
 *
 * Watches the MiniMax subscription quota in real time. When usage reaches a
 * threshold (default 95%), it interrupts running sessions and blocks every new
 * model call until the quota window resets, then re-prompts the stopped
 * sessions to continue (serially, one session at a time).
 *
 * On top of that it runs a task queue: tasks are added from the desktop side
 * panel (or the TUI commands) and stay bound to their session. Tasks are
 * dispatched strictly serially, only while the quota allows it, and only while
 * the auto-execute deadline has not passed. A task is marked "executed" the
 * moment it is handed to a session, so it can never run twice.
 *
 * Designed for OpenCode V2 server plugins.
 */
import { randomUUID } from "node:crypto"
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { Plugin } from "@opencode/plugin"
import {
  type EndpointId,
  type Evaluation,
  type WindowId,
  evaluateQuota,
  fetchMiniMaxQuota,
  isThresholdEnabled,
} from "./minimax"
import { WatchdogRpc, type WatchdogStatus, type QueueSnapshot, type QueueTask } from "./rpc"
import { createQueue } from "./queue"

export interface WatchdogOptions {
  /** Model used for queued tasks dispatched while a companion drives the sessions off-peak. */
  handoverTargetModel?: string
  /** Integration/credential ID in OpenCode that holds the MiniMax API key. Default "minimax-cn". */
  integrationID?: string
  /** "cn" | "international" | "auto" (from integrationID). Default "auto". */
  endpoint?: "cn" | "international" | "auto"
  /** Stop all tasks when used percent reaches this value. Default 95. */
  stopPercentUsed?: number
  /** Quota poll interval in ms. Default 60000. */
  pollMs?: number
  /** Extra wait after the reset time before resuming. Default 60000. */
  resumeBufferMs?: number
  /** Which windows to watch. Default ["5h", "weekly"]. */
  windows?: WindowId[]
  /** Sessions with a model dispatch within this window are interrupted on stop. Default 600000 (10 min). */
  interruptWindowMs?: number
  /** Re-prompt stopped sessions to continue after the reset. Default true. */
  autoResume?: boolean
  /** Text of the auto-resume prompt. */
  resumeText?: string
  /** Env var fallback for the API key. Default "MINIMAX_API_KEY". */
  apiKeyEnv?: string
  /** Request timeout in ms. Default 10000. */
  timeoutMs?: number
  /**
   * Wildcard patterns (case-insensitive, `*` supported) matched against `providerID`
   * and `providerID/modelID`. Only model calls matching at least one pattern are
   * recorded/blocked/interrupted; other models are untouched. Default:
   * [`"<integrationID>/*"`] — e.g. "minimax-cn/*", which excludes models such as
   * "opencode/minimax-m3.1-flash-free" (free pool, does not consume the subscription).
   */
  modelFilter?: string[]
  /** A queued task may run at most this many minutes before it is interrupted. Default 30. */
  maxTaskMinutes?: number
  /** How often the task queue looks for the next runnable task (ms). Default 3000. */
  dispatchIntervalMs?: number
  /** How long a resumed session may stay silent before the resume chain continues (ms). Default 180000. */
  resumeTimeoutMs?: number
  /**
   * Marker appended to the composer pill while the watchdog has paused the work,
   * so a low remaining quota is obvious at a glance. Default "⛔".
   */
  pausedMarker?: string
  /**
   * Dispatch queued tasks automatically during the daily idle window, without
   * turning the manual "auto execute" switch on. Default true.
   */
  idleAutoExecute?: boolean
  /** Idle window start, "HH:MM" local time. Default "22:00". */
  idleStart?: string
  /** Idle window end, "HH:MM" local time. Default "05:00" (crosses midnight). */
  idleEnd?: string
  /**
   * Maximum concurrent MiniMax sub-tasks when a rate/concurrency limit is hit.
   * Used in recovery guidance; MiniMax does not expose this via the remains API,
   * so this is a configurable/adaptive hint. Default 1 (fully serial).
   */
  maxParallelSubtasks?: number
  /** Cooldown after a rate-limit (2062/429 rate limit) error before retrying (ms). Default 30000. */
  rateLimitCooldownMs?: number
  /**
   * How many percentage points the usage must fall below the threshold before a
   * pause is lifted ahead of the scheduled re-check. A plan upgrade or a manual
   * reset restores the quota without waiting for the window to reset, so the
   * watchdog must pick that up; the margin keeps it from resuming on noise near
   * the threshold. Default 5 (with a 95% threshold: resume at <= 90% used).
   */
  earlyResumeMarginPercent?: number
  /**
   * Per-window stop thresholds (percent used). A window without an entry uses
   * `stopPercentUsed`. Example: { "5h": 95, weekly: 90 }.
   *
   * A value of `0` disables the window: its quota may be used up completely and
   * it will never pause anything, e.g. { weekly: 0 } when the weekly pool is
   * meant to be spent freely.
   */
  windowThresholds?: Partial<Record<WindowId, number>>
  /**
   * Weekly usage (percent used) that only raises a warning; the watchdog never
   * pauses because of it. Default 80.
   */
  weeklyWarnPercentUsed?: number
  /**
   * Per-model budget caps (percent used), keyed by a wildcard pattern that is
   * matched exactly like `modelFilter` (providerID / providerID/modelID /
   * modelID). Each entry holds one cap per window, e.g.
   * `{ "minimax-cn/MiniMax-M4": { weekly: 85 } }`.
   *
   * MiniMax reports a single shared quota pool, so this is a *budget split*,
   * not per-model accounting: when a model's cap is reached, requests for THAT
   * model are blocked while every other model keeps running. Default: M4 and
   * image models get a weekly cap of 85, the rest of the pool stays free.
   * Set `modelPolicy: {}` to switch the feature off.
   */
  modelPolicy?: Record<string, ModelPolicyEntry>
  /**
   * Companion plugin (DeepSeek off-peak failover). When it takes a stopped
   * session over, this watchdog must not prompt that session again — the two
   * would drive it at the same time. `enabled: false` turns the coordination
   * off (the companion then never takes over either), `autoInstall` only tries
   * to add the plugin to the config, which needs a restart to take effect.
   */
  companion?: {
    enabled?: boolean
    autoInstall?: boolean
    package?: string
    pluginID?: string
  }
}

/** Budget caps for one model pattern, keyed by window (percent used). */
export interface ModelPolicyEntry {
  weekly?: number
  "5h"?: number
  /** Display name in the panel and in the block message. Defaults to the pattern. */
  label?: string
}

/** A model whose budget cap is currently reached, so its requests are blocked. */
export interface ModelBlock {
  /** The policy pattern that matched. */
  pattern: string
  /** Display name of the blocked model. */
  label: string
  /** The window the cap belongs to. */
  window: WindowId
  /** Current usage of that window (percent used). */
  usedPercent: number
  /** The cap that was reached (percent used). */
  thresholdUsed: number
  /** When the window resets (epoch ms). */
  resetsAt: number | undefined
  /** When the block was detected (epoch ms). */
  at: number
}

interface WatchdogState {
  mode: "ok" | "paused" | "disabled"
  pausedAt?: number
  /** Re-check quota no earlier than this (epoch ms). */
  recheckAt?: number
  stoppedSessions: { sessionID: string; stoppedAt: number }[]
  /** Sessions that still have to be resumed, in order. */
  resumeQueue?: string[]
  /** Session whose resume prompt is currently in flight. */
  resumeActive?: string
  /** When the current resume prompt was sent (epoch ms). */
  resumeActiveAt?: number
  lastCheckMs?: number
  lastError?: string
  lastWorstPercentRemaining?: number
  /** sessionID -> epoch ms of the last model dispatch, persisted so a plugin re-init keeps it. */
  lastDispatch?: [string, number][]
  queueHandover?: { sessionID: string; originalModel: { providerID: string; id: string } | null; at: number }[]
  /**
   * Which plugin instance owns the watchdog. OpenCode reloads plugins without
   * disposing the previous instance, so several copies can end up polling and
   * overwriting the same state; the newest instance claims the lease and the
   * older ones retire as soon as they notice.
   */
  owner?: string
  ownerBeatAt?: number
  /**
   * Lease format version. An owner written by an older plugin build has no
   * version, so a freshly loaded instance may take the lease over from it —
   * otherwise a stale build would keep the watchdog forever.
   */
  ownerVersion?: number
  /** Last quota snapshot, so any instance can answer the status RPC from storage. */
  lastWindows?: WatchdogStatus["windows"]
  /** Last /watchdog-on|off control request applied by the owner. */
  lastControlID?: string
  lastControlAt?: number
  /**
   * Set by /watchdog-on when there are sessions waiting to continue. The owner
   * only calls resume() after the next quota check confirms the window is back.
   */
  pendingResume?: boolean
  /** Last rate-limit (2062/429 concurrency) event, for status/guidance. */
  rateLimit?: {
    at: number
    sessionID?: string
    message?: string
    /** Recommended parallel subtask limit after this rate limit. */
    parallelLimit: number
    /** When it is safe to retry (epoch ms). */
    cooldownUntil: number
  }
  /**
   * Why the current pause happened. "threshold" = the percentage threshold was
   * reached; "quota-error" = the upstream returned a quota error before the
   * percentage caught up. The pause message must reflect the real cause.
   */
  pauseCause?: "threshold" | "quota-error"
  /**
   * Which window crossed its threshold and caused the pause. The pause message
   * and the early-resume check work on that window, not on the worst one.
   */
  pausedWindow?: WindowId
  /**
   * Models whose budget cap is currently reached. Their requests are blocked
   * while the other models keep running.
   */
  modelBlocks?: ModelBlock[]
}

/**
 * A manual on/off request. Commands may be served by any plugin instance (often
 * a dormant one), so they must never write the whole state: they only drop this
 * small request and the owner applies it on its next tick.
 */
interface WatchdogControl {
  desiredMode: "ok" | "disabled"
  at: number
  requestID: string
  /** /watchdog-on should continue the sessions that were stopped by a pause. */
  pendingResume?: boolean
}

/** Sessions that were stopped by a pause and must be resumed. Append-only until a resume. */
interface StoppedEntry {
  sessionID: string
  stoppedAt: number
}

const STORAGE_KEY = "state"
const QUEUE_STORAGE_KEY = "queue"
/** Append-only ledger of sessions to resume; survives state clobbering across plugin reloads. */
const STOPPED_KEY = "stopped"
/** sessionID -> epoch ms of the last managed model dispatch, shared by all instances. */
const DISPATCH_KEY = "dispatch"
/** Set by any instance that saw a real quota error; the owner turns it into a pause. */
const PAUSE_REQUEST_KEY = "pauseRequest"
/** Manual /watchdog-on|off request; only the owner applies it. */
const CONTROL_KEY = "control"
/** How long an instance stays the owner without refreshing its heartbeat. */
const LEASE_MS = 180_000
/** Bumped whenever the shared state layout changes incompatibly. */
const LEASE_VERSION = 2
/** Storage reads are cached briefly so the guard hook does not hit sqlite per call. */
const STATE_CACHE_MS = 1_500
const DEFAULT_RESUME_TEXT =
  "[quota-watchdog] MiniMax 额度窗口已刷新，额度已恢复。请从中断处继续完成刚才被暂停的任务。"

/** Human readable names of the quota windows. */
const WINDOW_LABELS: Record<string, string> = { "5h": "5 小时窗口", weekly: "每周窗口" }

const LOG = "[quota-watchdog]"

/**
 * The server's own stdout is not captured anywhere the user can read, so the
 * plugin also appends its diagnostics to a file next to the OpenCode data dir.
 */
const DATA_DIR = process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share", "opencode")
const LOG_FILE = join(DATA_DIR, "quota-watchdog.log")
/** Append-only history of stopped / resumed sessions, one JSON object per line. */
const EVENTS_FILE = join(DATA_DIR, "quota-watchdog-events.jsonl")
/** Static HTML view of EVENTS_FILE, opened from the side panel. */
const REPORT_FILE = join(DATA_DIR, "quota-watchdog-report.html")

// ── companion handshake (deepseek-failover) ─────────────────────────────────
// Plugin storage is namespaced per plugin, so the companion cannot read our kv.
// These two files are the only channel: we publish the pause state + stopped
// session IDs, and we read which sessions the companion currently drives so the
// resume chain never prompts a session that is already running elsewhere.
const STATUS_FILE = join(DATA_DIR, "quota-watchdog-status.json")
const HANDOVER_FILE = join(DATA_DIR, "deepseek-handover.json")
const CONFIG_CANDIDATES = [
  join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "opencode", "opencode.jsonc"),
  join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "opencode", "opencode.json"),
]

/**
 * Sessions currently owned by the companion plugin. An expired lease means the
 * companion is gone, so its sessions are ours again — that keeps a crashed
 * companion from parking sessions forever.
 */
function readHandoverFile(): {
  active: boolean
  sessions: Set<string>
  targetModel?: { providerID: string; id: string }
} {
  try {
    const raw = readFileSync(HANDOVER_FILE, "utf8")
    const parsed = JSON.parse(raw) as {
      active?: boolean
      expiresAt?: number
      sessions?: Array<{ sessionID?: string }>
      targetModel?: { providerID?: string; id?: string }
    }
    if (!parsed || parsed.active !== true) return { active: false, sessions: new Set() }
    if (typeof parsed.expiresAt !== "number" || parsed.expiresAt <= Date.now()) return { active: false, sessions: new Set() }
    const ids = (parsed.sessions ?? [])
      .map((entry) => entry?.sessionID)
      .filter((id): id is string => typeof id === "string" && id.length > 0)
    const target = parsed.targetModel
    const targetModel =
      target && typeof target.providerID === "string" && typeof target.id === "string"
        ? { providerID: target.providerID, id: target.id }
        : undefined
    return { active: true, sessions: new Set(ids), targetModel }
  } catch {
    return { active: false, sessions: new Set() }
  }
}

function parseModelString(value?: string): { providerID: string; id: string } | undefined {
  if (!value) return undefined
  const index = value.indexOf("/")
  if (index <= 0 || index === value.length - 1) return undefined
  return { providerID: value.slice(0, index), id: value.slice(index + 1) }
}

function companionSessions(): Set<string> {
  return readHandoverFile().sessions
}

/** DeepSeek failover plugin: presence check + optional config entry. */
async function ensureCompanion(
  ctx: { plugin: { list: () => Promise<{ data: ReadonlyArray<{ id?: string; source?: { type?: string; path?: string } }> }> } },
  config: { enabled?: boolean; autoInstall?: boolean; package?: string; pluginID?: string } | undefined,
): Promise<string> {
  if (config?.enabled === false) return "companion 已禁用"
  const wantedID = config?.pluginID ?? "deepseek-failover"
  try {
    const list = await ctx.plugin.list()
    const found = (list?.data ?? []).some((item) => {
      const id = String(item.id ?? "")
      if (id === wantedID || id.includes(wantedID)) return true
      const source = item.source
      return source?.type === "local" && !!config?.package && source.path === config.package
    })
    if (found) return "companion 已加载"
  } catch (error) {
    log(`companion check failed: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (config?.autoInstall !== true) return `companion 未安装（${wantedID}）`
  if (!config.package) return "companion 未安装，且未配置 package 路径"
  for (const candidate of CONFIG_CANDIDATES) {
    let text: string
    try {
      text = readFileSync(candidate, "utf8")
    } catch {
      continue
    }
    if (text.includes(config.package)) return `companion 已写入配置，重启后生效（${candidate}）`
    const index = text.search(/"plugins?"\s*:\s*\[/)
    if (index < 0) continue
    const bracket = text.indexOf("[", index)
    if (bracket < 0) continue
    const entry = `\n    { "package": ${JSON.stringify(config.package)}, "options": {} },`
    try {
      writeFileSync(`${candidate}.bak-quota-watchdog`, text, "utf8")
      writeFileSync(candidate, text.slice(0, bracket + 1) + entry + text.slice(bracket + 1), "utf8")
      return `companion 已写入 ${candidate}，重启后生效`
    } catch (error) {
      return `companion 配置写入失败：${error instanceof Error ? error.message : String(error)}`
    }
  }
  return "companion 未安装，且找不到可写入的配置文件"
}

let logDirReady = false

function log(message: string): void {
  const line = `${new Date().toISOString()} ${LOG} ${message}`
  console.log(line)
  try {
    if (!logDirReady) {
      mkdirSync(dirname(LOG_FILE), { recursive: true })
      logDirReady = true
    }
    appendFileSync(LOG_FILE, `${line}\n`)
  } catch {
    // Never let logging break the watchdog.
  }
}

/** One row of the stop/resume history shown in the generated report. */
interface WatchdogEvent {
  at: number
  kind: "paused" | "stopped" | "blocked" | "resumed" | "resume-sent" | "resume-failed" | "control"
  sessionID?: string
  title?: string
  detail?: string
}

const EVENT_LABELS: Record<WatchdogEvent["kind"], string> = {
  paused: "进入暂停",
  stopped: "中断会话",
  blocked: "拦截请求",
  resumed: "恢复监控",
  "resume-sent": "自动继续",
  "resume-failed": "继续失败",
  control: "手动切换",
}

const EVENT_COLORS: Record<WatchdogEvent["kind"], string> = {
  paused: "#ef4444",
  stopped: "#f97316",
  blocked: "#f59e0b",
  resumed: "#22c55e",
  "resume-sent": "#3b82f6",
  "resume-failed": "#a855f7",
  control: "#64748b",
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
}

function readEvents(limit: number): WatchdogEvent[] {
  try {
    if (!existsSync(EVENTS_FILE)) return []
    const lines = readFileSync(EVENTS_FILE, "utf8").split("\n").filter(Boolean)
    const events: WatchdogEvent[] = []
    for (const line of lines.slice(-limit)) {
      try {
        const parsed = JSON.parse(line) as WatchdogEvent
        if (parsed && typeof parsed.at === "number" && typeof parsed.kind === "string") events.push(parsed)
      } catch {
        // Skip a torn line; the history must never fail to render.
      }
    }
    return events
  } catch {
    return []
  }
}

function renderReport(events: WatchdogEvent[]): string {
  const rows = [...events].reverse()
  const count = (kind: WatchdogEvent["kind"]) => events.filter((event) => event.kind === kind).length
  const fmt = (epochMs: number) =>
    new Date(epochMs).toLocaleString("zh-CN", { hour12: false, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" })
  /** Local YYYY-MM-DD, used by the date-range filter in the page. */
  const dayKey = (epochMs: number) => {
    const date = new Date(epochMs)
    const pad = (value: number) => String(value).padStart(2, "0")
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
  }
  const body = rows.length
    ? rows
        .map((event) => {
          const color = EVENT_COLORS[event.kind] ?? "#9ca3af"
          const label = EVENT_LABELS[event.kind] ?? event.kind
          const who = event.title ? `${event.title}<span class="sid">${escapeHtml(event.sessionID ?? "")}</span>` : event.sessionID ? `<span class="sid">${escapeHtml(event.sessionID)}</span>` : "—"
          return `<tr data-date="${dayKey(event.at)}" data-kind="${event.kind}">
  <td class="time">${fmt(event.at)}</td>
  <td><span class="badge" style="background:${color}22;color:${color};border-color:${color}55">${label}</span></td>
  <td class="who">${who}</td>
  <td class="detail">${escapeHtml(event.detail ?? "")}</td>
</tr>`
        })
        .join("\n")
    : `<tr><td colspan="4" class="empty">还没有记录。额度达到阈值时，被中断和自动继续的会话会出现在这里。</td></tr>`

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="refresh" content="15">
<title>MiniMax 额度看门狗 · 行为记录</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin: 0; padding: 32px 28px 60px; background: #0b0f17; color: #e5e7eb;
         font: 14px/1.6 -apple-system, BlinkMacSystemFont, "PingFang SC", "Segoe UI", sans-serif; }
  h1 { font-size: 20px; margin: 0 0 4px; font-weight: 650; }
  .sub { color: #8b93a7; font-size: 12px; margin-bottom: 20px; }
  .cards { display: flex; gap: 12px; flex-wrap: wrap; margin-bottom: 22px; }
  .card { background: #131926; border: 1px solid #1f2737; border-radius: 10px; padding: 10px 16px; min-width: 110px; }
  .card b { display: block; font-size: 22px; line-height: 1.2; }
  .card span { color: #8b93a7; font-size: 11px; }
  table { width: 100%; border-collapse: collapse; background: #131926; border: 1px solid #1f2737; border-radius: 10px; overflow: hidden; }
  th, td { text-align: left; padding: 10px 14px; border-bottom: 1px solid #1f2737; vertical-align: top; }
  th { font-size: 11px; letter-spacing: .04em; text-transform: uppercase; color: #8b93a7; background: #101623; font-weight: 600; }
  tr:last-child td { border-bottom: none; }
  tr:hover td { background: #161e2d; }
  .time { white-space: nowrap; color: #b6bdcb; font-variant-numeric: tabular-nums; font-size: 12px; }
  .badge { display: inline-block; padding: 2px 9px; border-radius: 999px; border: 1px solid; font-size: 11px; font-weight: 600; white-space: nowrap; }
  .who { font-weight: 550; }
  .sid { display: block; color: #6b7385; font-size: 10px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
  .detail { color: #b6bdcb; font-size: 12px; }
  .empty { text-align: center; color: #8b93a7; padding: 40px 14px; }
  .filters { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; margin-bottom: 18px;
             background: #131926; border: 1px solid #1f2737; border-radius: 10px; padding: 10px 14px; }
  .filters label { display: inline-flex; align-items: center; gap: 6px; color: #8b93a7; font-size: 12px; }
  .filters input[type=date] { background: #0b0f17; color: #e5e7eb; border: 1px solid #2a3446; border-radius: 7px;
                              padding: 5px 8px; font: inherit; font-size: 12px; color-scheme: dark; }
  .filters button { background: #182031; color: #c7cedb; border: 1px solid #2a3446; border-radius: 7px;
                    padding: 5px 12px; font: inherit; font-size: 12px; cursor: pointer; }
  .filters button:hover { background: #1f2937; border-color: #3b4759; }
  .filters .spacer { flex: 1; }
  .filters .shown { color: #8b93a7; font-size: 12px; font-variant-numeric: tabular-nums; }
</style>
</head>
<body>
  <h1>MiniMax 额度看门狗 · 行为记录</h1>
  <div class="sub">由 quota-watchdog 自动生成 · ${fmt(Date.now())} · 每 15 秒自动刷新</div>
  <div class="filters">
    <label>从 <input type="date" id="from"></label>
    <label>到 <input type="date" id="to"></label>
    <button data-range="today">今天</button>
    <button data-range="7">近 7 天</button>
    <button data-range="30">近 30 天</button>
    <button data-range="all">全部</button>
    <span class="spacer"></span>
    <span class="shown" id="shown"></span>
  </div>
  <div class="cards">
    <div class="card"><b id="c-stopped">${count("stopped") + count("blocked")}</b><span>被停止的会话</span></div>
    <div class="card"><b id="c-sent">${count("resume-sent")}</b><span>自动继续</span></div>
    <div class="card"><b id="c-paused">${count("paused")}</b><span>进入暂停</span></div>
    <div class="card"><b id="c-resumed">${count("resumed")}</b><span>恢复监控</span></div>
    <div class="card"><b id="c-total">${events.length}</b><span>记录总数</span></div>
  </div>
  <table>
    <thead><tr><th>时间</th><th>事件</th><th>会话</th><th>说明</th></tr></thead>
    <tbody>
${body}
    </tbody>
  </table>
<script>
(function () {
  var rows = Array.prototype.slice.call(document.querySelectorAll('tbody tr[data-date]'));
  var from = document.getElementById('from');
  var to = document.getElementById('to');
  var shownEl = document.getElementById('shown');
  var cards = {
    stopped: document.getElementById('c-stopped'),
    sent: document.getElementById('c-sent'),
    paused: document.getElementById('c-paused'),
    resumed: document.getElementById('c-resumed'),
    total: document.getElementById('c-total')
  };
  function pad(n) { return n < 10 ? '0' + n : '' + n; }
  function iso(d) { return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); }
  function apply(save) {
    var f = from.value;
    var t = to.value;
    var stopped = 0, sent = 0, paused = 0, resumed = 0, shown = 0;
    for (var i = 0; i < rows.length; i++) {
      var tr = rows[i];
      var day = tr.getAttribute('data-date');
      var ok = (!f || day >= f) && (!t || day <= t);
      tr.style.display = ok ? '' : 'none';
      if (!ok) continue;
      shown++;
      var kind = tr.getAttribute('data-kind');
      if (kind === 'stopped' || kind === 'blocked') stopped++;
      else if (kind === 'resume-sent') sent++;
      else if (kind === 'paused') paused++;
      else if (kind === 'resumed') resumed++;
    }
    cards.stopped.textContent = stopped;
    cards.sent.textContent = sent;
    cards.paused.textContent = paused;
    cards.resumed.textContent = resumed;
    cards.total.textContent = shown;
    shownEl.textContent = '显示 ' + shown + ' / ' + rows.length + ' 条';
    if (save) {
      try {
        localStorage.setItem('wd-from', f);
        localStorage.setItem('wd-to', t);
      } catch (e) {}
    }
  }
  function quick(kind) {
    var now = new Date();
    if (kind === 'all') {
      from.value = '';
      to.value = '';
    } else if (kind === 'today') {
      from.value = iso(now);
      to.value = iso(now);
    } else {
      var days = parseInt(kind, 10);
      from.value = iso(new Date(now.getTime() - (days - 1) * 86400000));
      to.value = iso(now);
    }
    apply(true);
  }
  try {
    from.value = localStorage.getItem('wd-from') || '';
    to.value = localStorage.getItem('wd-to') || '';
  } catch (e) {}
  from.addEventListener('change', function () { apply(true); });
  to.addEventListener('change', function () { apply(true); });
  Array.prototype.forEach.call(document.querySelectorAll('[data-range]'), function (btn) {
    btn.addEventListener('click', function () { quick(btn.getAttribute('data-range')); });
  });
  apply(false);
})();
</script>
</body>
</html>
`
}

/** Rebuilds the static report from the event log; returns its path and row count. */
function writeReport(): { path: string; count: number } {
  const events = readEvents(500)
  try {
    if (!logDirReady) {
      mkdirSync(dirname(REPORT_FILE), { recursive: true })
      logDirReady = true
    }
    writeFileSync(REPORT_FILE, renderReport(events))
  } catch {
    // The caller reports the path; a failed write shows up as a missing file.
  }
  return { path: REPORT_FILE, count: events.length }
}


function stringifyBody(body: unknown): string {
  if (body === undefined || body === null) return ""
  try {
    if (typeof body === "string") return body
    return JSON.stringify(body)
  } catch {
    return String(body)
  }
}

interface QuotaErrorLike {
  status?: number
  message?: string
  response?: { body?: unknown }
}

/**
 * Classifies provider errors so rate/concurrency limits are not treated as
 * subscription exhaustion. MiniMax 2062 "Token Plan 速率限制" means too many
 * concurrent/rate-limited requests while quota may still remain.
 */
function classifyProviderError(
  error?: QuotaErrorLike,
): "quota" | "rate_limit" | "overload" | "none" {
  if (!error) return "none"
  const status = error.status ?? 0
  const text = `${error.message ?? ""} ${stringifyBody(error.response?.body)}`.toLowerCase()
  const overloadWords = ["负载", "高峰", "overload", "529", "2064", "busy"]
  if (overloadWords.some((word) => text.includes(word))) return "overload"

  // MiniMax 2062 is a Token Plan rate/concurrency limit; quota may still remain.
  const rateLimitSignals = ["2062", "速率限制", "concurrency", "并发", "rate limit", "too many requests"]
  const isRateLimit = rateLimitSignals.some((word) => text.includes(word.toLowerCase()))
  const quotaWords = [
    "额度不足",
    "余额不足",
    "配额不足",
    "quota exceeded",
    "insufficient_quota",
    "insufficient quota",
    "billing",
    "exceeded your plan",
    "plan limit exceeded",
  ]
  const isQuotaExhausted = quotaWords.some((word) => text.includes(word.toLowerCase()))

  if (isRateLimit && !isQuotaExhausted) return "rate_limit"
  if (isQuotaExhausted) return "quota"
  // Unknown 429: be conservative and treat as quota exhaustion (old behavior),
  // because pausing is safer than burning through remaining subscription quota.
  if (status === 429) return "quota"
  return "none"
}

/** True when the error means "the subscription is exhausted". */
function isQuotaError(error?: QuotaErrorLike): boolean {
  return classifyProviderError(error) === "quota"
}

function formatWhen(epochMs: number | undefined): string {
  if (!epochMs) return "未知"
  return new Date(epochMs).toLocaleString("zh-CN", { hour12: false })
}

/** Strips the command name from a command prompt, tolerating "/name", "name" and ":". */
function extractCommandText(text: string | undefined, name: string): string {
  if (!text) return ""
  return text
    .trim()
    .replace(new RegExp(`^/?${name}\\b[:\\s]*`, "i"), "")
    .replace(/^[:\-\s]+/, "")
    .trim()
}

export default Plugin.define({
  id: "quota-watchdog",
  async setup(ctx) {
    const options: Required<Omit<WatchdogOptions, "endpoint" | "resumeText" | "modelFilter" | "windowThresholds" | "modelPolicy" | "companion">> &
      Pick<WatchdogOptions, "endpoint" | "resumeText" | "modelFilter" | "windowThresholds" | "modelPolicy" | "companion"> = {
      integrationID: "minimax-cn",
      endpoint: "auto",
      stopPercentUsed: 95,
      pollMs: 60_000,
      resumeBufferMs: 60_000,
      windows: ["5h", "weekly"],
      interruptWindowMs: 600_000,
      autoResume: true,
      apiKeyEnv: "MINIMAX_API_KEY",
      timeoutMs: 10_000,
      maxTaskMinutes: 30,
      dispatchIntervalMs: 3_000,
      resumeTimeoutMs: 180_000,
      pausedMarker: "⛔",
      idleAutoExecute: true,
      idleStart: "22:00",
      idleEnd: "05:00",
      maxParallelSubtasks: 1,
      earlyResumeMarginPercent: 5,
      rateLimitCooldownMs: 30_000,
      companion: undefined,
    handoverTargetModel: "deepseek/deepseek-flash",
      weeklyWarnPercentUsed: 80,
      resumeText: undefined,
      ...((ctx.options ?? {}) as WatchdogOptions),
    }
    const modelFilter: string[] =
      Array.isArray(options.modelFilter) && options.modelFilter.length > 0
        ? options.modelFilter
        : [`${options.integrationID}/*`]
    /** Per-window stop thresholds (percent used); missing windows use stopPercentUsed. */
    const windowThresholds: Partial<Record<WindowId, number>> =
      options.windowThresholds && typeof options.windowThresholds === "object" ? options.windowThresholds : {}
    /**
     * Per-model budget caps. MiniMax has one shared quota pool, so this is a
     * budget split: the heavy models stop first and the cheap ones keep the
     * remaining weekly quota alive. An explicit empty object disables it.
     */
    const modelPolicy: Record<string, ModelPolicyEntry> =
      options.modelPolicy === undefined
        ? {
            [`${options.integrationID}/MiniMax-M4`]: { weekly: 85, label: "M4" },
            [`${options.integrationID}/*image*`]: { weekly: 85, label: "画图模型" },
          }
        : options.modelPolicy

    /** Case-insensitive wildcard match against providerID and providerID/modelID. */
    function matchesModelFilter(model: { providerID?: string; id?: string } | undefined): boolean {
      // These hook kinds are documented to always carry a model ref; if one ever
      // arrives without one, fail closed (treat as managed) to protect the quota.
      if (!model || typeof model.providerID !== "string" || typeof model.id !== "string") return true
      const candidates = [model.providerID, `${model.providerID}/${model.id}`, model.id]
      return modelFilter.some((pattern) => {
        const regex = new RegExp(
          pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*"),
          "i",
        )
        return candidates.some((candidate) => regex.test(candidate))
      })
    }

    /**
     * Match a model against one policy pattern (same syntax as modelFilter).
     * Unlike matchesModelFilter this fails open: a model without a ref simply
     * does not match a budget pattern.
     */
    function matchesPattern(
      model: { providerID?: string; id?: string } | undefined,
      pattern: string,
    ): boolean {
      if (!model || typeof model.providerID !== "string" || typeof model.id !== "string") return false
      const candidates = [model.providerID, `${model.providerID}/${model.id}`, model.id]
      const regex = new RegExp(
        pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*"),
        "i",
      )
      return candidates.some((candidate) => regex.test(candidate))
    }

    /** The stop threshold (percent used) that applies to a window. */
    function thresholdFor(window: WindowId): number {
      const configured = windowThresholds[window]
      return typeof configured === "number" && Number.isFinite(configured) ? configured : options.stopPercentUsed
    }

    /** Weekly usage (percent used) that raises a warning without pausing. */
    function weeklyWarnThreshold(): number {
      const configured = options.weeklyWarnPercentUsed
      return typeof configured === "number" && Number.isFinite(configured) ? configured : 80
    }

    /**
     * Which models have used up their share of the shared quota pool. The
     * MiniMax remains API only reports the merged percentage, so this is a
     * budget split: the heavy models stop first and the rest keep running.
     */
    function evaluateModelBlocks(evaluation: Evaluation): ModelBlock[] {
      const blocks: ModelBlock[] = []
      for (const [pattern, policy] of Object.entries(modelPolicy)) {
        if (!policy || typeof policy !== "object") continue
        for (const window of options.windows) {
          const cap = policy[window]
          if (typeof cap !== "number" || !Number.isFinite(cap)) continue
          const windowState = evaluation.windowStates.find((item) => item.window === window)
          if (!windowState) continue
          if (windowState.usedPercent < cap) continue
          blocks.push({
            pattern,
            label: policy.label ?? pattern,
            window,
            usedPercent: windowState.usedPercent,
            thresholdUsed: cap,
            resetsAt: windowState.resetsAt,
            at: Date.now(),
          })
        }
      }
      return blocks
    }

    /** The block message shown to the session whose model hit its budget cap. */
    function modelBlockMessage(block: ModelBlock): string {
      const windowName = WINDOW_LABELS[block.window] ?? block.window
      return `${LOG} ${block.label} 已达${windowName}预算上限（已用 ${block.usedPercent}%，上限 ${block.thresholdUsed}%）。MiniMax 的${windowName}额度由所有模型共享，插件按模型做了预算切分，因此只拦截该模型的请求，其它模型不受影响。请改用其它模型继续当前任务，或等待 ${formatWhen(block.resetsAt)} ${windowName}刷新后再重试该步骤。`
    }
    const endpoint: EndpointId =
      options.endpoint === "cn" || options.endpoint === "international"
        ? options.endpoint
        : options.integrationID.toLowerCase().includes("cn")
          ? "cn"
          : "international"

    const stored = (await ctx.storage.get(STORAGE_KEY)) as WatchdogState | undefined
    // A session that was being resumed when the plugin got re-initialised (the
    // server evicts location services from time to time) must not be lost.
    const restoredActive =
      stored && typeof stored === "object" && typeof stored.resumeActive === "string" ? stored.resumeActive : undefined
    const state: WatchdogState =
      stored && typeof stored === "object" && typeof stored.mode === "string"
        ? {
            ...stored,
            stoppedSessions: Array.isArray(stored.stoppedSessions) ? stored.stoppedSessions : [],
            resumeQueue: Array.isArray(stored.resumeQueue) ? stored.resumeQueue : [],
            resumeActive: undefined,
            resumeActiveAt: undefined,
          }
        : { mode: "ok", stoppedSessions: [], resumeQueue: [] }
    const restoredQueue = state.resumeQueue ?? []
    if (restoredActive && !restoredQueue.includes(restoredActive)) {
      state.resumeQueue = [restoredActive, ...restoredQueue]
    }

    // Recover the append-only "must resume" ledger. It is written the moment a
    // session is stopped, so a reload (or another instance overwriting the main
    // state) can never erase a session that still needs its continuation.
    try {
      const ledger = (await ctx.storage.get(STOPPED_KEY)) as StoppedEntry[] | undefined
      if (Array.isArray(ledger)) {
        for (const entry of ledger) {
          if (
            entry &&
            typeof entry.sessionID === "string" &&
            !state.stoppedSessions.some((item) => item.sessionID === entry.sessionID)
          ) {
            state.stoppedSessions.push({
              sessionID: entry.sessionID,
              stoppedAt: typeof entry.stoppedAt === "number" ? entry.stoppedAt : Date.now(),
            })
          }
        }
      }
    } catch (error) {
      log(`stopped ledger read failed: ${error instanceof Error ? error.message : String(error)}`)
    }
    // Sessions left over from a pause that was already lifted must still be continued.
    if (state.mode !== "paused" && state.stoppedSessions.length > 0) {
      const pending = new Set(state.resumeQueue ?? [])
      for (const entry of state.stoppedSessions) {
        if (!pending.has(entry.sessionID)) {
          state.resumeQueue = [...(state.resumeQueue ?? []), entry.sessionID]
          pending.add(entry.sessionID)
        }
      }
      state.stoppedSessions = []
    }

    /** Identity of this plugin instance; only the owner polls and writes state. */
    const instanceID = randomUUID()
    let retired = false

    /** sessionID -> epoch ms of the last model dispatch, used to find live tasks. */
    const lastDispatch = new Map<string, number>()
    if (stored && Array.isArray(stored.lastDispatch)) {
      for (const entry of stored.lastDispatch) {
        if (Array.isArray(entry) && typeof entry[0] === "string" && typeof entry[1] === "number") {
          lastDispatch.set(entry[0], entry[1])
        }
      }
    }

    /** Failed resume attempts per session, so a broken session is retried a few times. */
    const resumeAttempts = new Map<string, number>()

    /** Most recent evaluation, kept in memory for the live status payload. */
    let lastEvaluation: Evaluation | undefined

    function windowsPayload(): WatchdogStatus["windows"] {
      return (lastEvaluation?.rows ?? []).map((row) => ({
        window: row.window,
        model: row.model,
        percentRemaining: row.percentRemaining ?? null,
        usedPercent: row.percentRemaining !== undefined ? Math.round(100 - row.percentRemaining) : null,
        resetsAt: row.resetsAt ?? null,
        thresholdUsed: thresholdFor(row.window),
      }))
    }

    /**
     * Persisted windows can predate per-window thresholds (older versions stored
     * rows without `thresholdUsed`). Never let a stale row break the RPC schema:
     * fall back to the configured threshold for that window.
     */
    function normalizeWindows(rows: WatchdogStatus["windows"] | undefined): WatchdogStatus["windows"] {
      return (rows ?? windowsPayload()).map((row) => ({
        ...row,
        thresholdUsed:
          typeof row.thresholdUsed === "number" && Number.isFinite(row.thresholdUsed)
            ? row.thresholdUsed
            : thresholdFor(row.window as WindowId),
      }))
    }

    /**
     * The RPC route may be served by an instance that is not the owner (the
     * registration slot is first come first served), so the status is built from
     * the persisted state instead of this instance's memory.
     */
    function buildStatus(fresh?: WatchdogState): WatchdogStatus {
      const snapshot = fresh && typeof fresh.mode === "string" ? fresh : state
      const rl = snapshot.rateLimit
      const windows = normalizeWindows(snapshot.lastWindows)
      // The weekly warning is derived from the persisted window snapshot, so a
      // dormant instance answers with the same numbers as the owner.
      const weeklyRow = (snapshot.lastWindows ?? []).find((row) => row.window === "weekly")
      const warnAt = weeklyWarnThreshold()
      const weeklyWarning =
        weeklyRow && typeof weeklyRow.usedPercent === "number" && weeklyRow.usedPercent >= warnAt
          ? {
              usedPercent: weeklyRow.usedPercent,
              thresholdUsed: warnAt,
              resetsAt: weeklyRow.resetsAt ?? null,
            }
          : null
      // A pause recorded by an older version has no `pausedWindow`. Derive it
      // from the window that is actually over its threshold so the GUI can still
      // name it instead of showing a bare pause.
      const pausedWindow =
        snapshot.pausedWindow ??
        (snapshot.mode === "paused"
          ? (windows.find(
              (row) =>
                typeof row.usedPercent === "number" &&
                (row.thresholdUsed > 0
                  ? row.usedPercent >= row.thresholdUsed
                  : (row.percentRemaining ?? 1) <= 0),
            )?.window as WindowId | undefined)
          : undefined)
      return {
        mode: snapshot.mode,
        endpoint,
        integrationID: options.integrationID,
        stopPercentUsed: options.stopPercentUsed,
        windows,
        worstPercentRemaining: snapshot.lastWorstPercentRemaining ?? null,
        nextResetAt: snapshot.recheckAt ?? null,
        stoppedSessions: Array.isArray(snapshot.stoppedSessions) ? snapshot.stoppedSessions.length : 0,
        lastCheckMs: snapshot.lastCheckMs ?? null,
        lastError: snapshot.lastError ?? null,
        heartbeatAt: typeof snapshot.ownerBeatAt === "number" ? snapshot.ownerBeatAt : null,
        heartbeatStaleAfterMs: LEASE_MS,
        pausedMarker: options.pausedMarker,
        pauseCause: snapshot.pauseCause ?? null,
        pausedWindow: pausedWindow ?? null,
        modelBlocks: Array.isArray(snapshot.modelBlocks)
          ? snapshot.modelBlocks.map((item) => ({ ...item, resetsAt: item.resetsAt ?? null }))
          : [],
        weeklyWarning,
        rateLimit: rl
          ? {
              at: rl.at,
              sessionID: rl.sessionID ?? null,
              message: rl.message ?? null,
              parallelLimit: typeof rl.parallelLimit === "number" ? rl.parallelLimit : parallelLimitCap(),
              cooldownUntil: rl.cooldownUntil,
            }
          : null,
        executionHint:
          rl && typeof rl.cooldownUntil === "number" && rl.cooldownUntil > Date.now()
            ? rateLimitMessage(rl)
            : null,
      }
    }

    /**
     * Snapshot for companion plugins. Written on every state change, atomically,
     * so a reader never sees a half-written file.
     */
    // A queued task may target a session that was not stopped by the quota
    // pause. While a companion drives the sessions off-peak, switch it over (and
    // remember the original model so the companion can restore it on drain).
    async function ensureHandoverModel(sessionID: string): Promise<void> {
      const handover = readHandoverFile()
      if (!handover.active) return
      const target = handover.targetModel ?? parseModelString(options.handoverTargetModel)
      if (!target) return
      try {
        const info = (await ctx.session.get({ sessionID } as never)) as { model?: { providerID?: string; id?: string } } | undefined
        const current = info?.model
        if (!current?.providerID || !current?.id) return
        if (current.providerID === target.providerID && current.id === target.id) return
        const list = state.queueHandover ?? []
        if (!list.some((entry) => entry.sessionID === sessionID)) {
          list.push({ sessionID, originalModel: { providerID: current.providerID, id: current.id }, at: Date.now() })
          state.queueHandover = list
        }
        await ctx.session.switchModel({ sessionID, model: { providerID: target.providerID, id: target.id } } as never)
        log(`queue handover ${sessionID}: ${current.providerID}/${current.id} -> ${target.providerID}/${target.id}`)
        await persist()
      } catch (error) {
        log(`queue handover switch failed for ${sessionID}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }

    function writeStatusSnapshot(): void {
      try {
        mkdirSync(DATA_DIR, { recursive: true })
        const payload = {
          mode: state.mode,
          pauseCause: state.pauseCause ?? null,
          pausedWindow: state.pausedWindow ?? null,
          worstPercentRemaining: state.lastWorstPercentRemaining ?? null,
          stoppedSessionIDs: (state.stoppedSessions ?? []).map((entry) => entry.sessionID),
          resumeQueue: state.resumeQueue ?? [],
          queueSessions: (state.queueHandover ?? []).map((entry) => ({
            sessionID: entry.sessionID,
            originalModel: entry.originalModel,
          })),
          heartbeatAt: state.ownerBeatAt ?? Date.now(),
          updatedAt: Date.now(),
        }
        // Several instances may persist at once; a pid-only suffix collides.
        const temp = `${STATUS_FILE}.${process.pid}.${Math.random().toString(36).slice(2, 10)}.tmp`
        writeFileSync(temp, `${JSON.stringify(payload, null, 2)}\n`, "utf8")
        renameSync(temp, STATUS_FILE)
      } catch (error) {
        log(`status snapshot failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }

    // If the companion vanished without draining (crash, switch off, lease
    // expired) the queue sessions it was supposed to drive would be stranded on
    // DeepSeek. Switch them back to the model they came from.
    async function restoreQueueHandover(): Promise<void> {
      const list = state.queueHandover ?? []
      if (list.length === 0 || readHandoverFile().active) return
      const target = parseModelString(options.handoverTargetModel)
      for (const entry of list) {
        const original = entry.originalModel
        if (!original) continue
        try {
          const info = (await ctx.session.get({ sessionID: entry.sessionID } as never)) as { model?: { providerID?: string; id?: string } } | undefined
          const current = info?.model
          if (!current?.providerID || !current?.id) continue
          if (target && (current.providerID !== target.providerID || current.id !== target.id)) continue
          await ctx.session.switchModel({
            sessionID: entry.sessionID,
            model: { providerID: original.providerID, id: original.id },
          } as never)
          log(`queue handover restore ${entry.sessionID}: ${current.providerID}/${current.id} -> ${original.providerID}/${original.id}`)
        } catch (error) {
          log(`queue handover restore failed for ${entry.sessionID}: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      state.queueHandover = []
    }

    async function persist(): Promise<void> {
      // The dispatch map is persisted as well: a plugin re-init wipes memory and
      // the pause logic needs to know which sessions were live.
      await restoreQueueHandover()
      state.lastDispatch = [...lastDispatch.entries()]
      await ctx.storage.set(STORAGE_KEY, JSON.parse(JSON.stringify(state)))
      stateCache = undefined
      // Publish a snapshot for companion plugins (deepseek-failover): they cannot
      // read our namespaced storage, so the pause state and the stopped session
      // IDs travel through a shared file instead.
      writeStatusSnapshot()
    }

    // ── shared state helpers ────────────────────────────────────────────────
    // OpenCode may keep several plugin instances alive at once and only one of
    // them owns the hook/RPC registration slot, so anything a hook decides must
    // come from storage rather than from this instance's memory.
    let stateCache: { at: number; value: WatchdogState | undefined } | undefined

    async function readState(force = false): Promise<WatchdogState | undefined> {
      const now = Date.now()
      if (!force && stateCache && now - stateCache.at < STATE_CACHE_MS) return stateCache.value
      try {
        const value = (await ctx.storage.get(STORAGE_KEY)) as WatchdogState | undefined
        stateCache = { at: now, value }
        return value
      } catch {
        return stateCache?.value
      }
    }

    /** sessionID -> epoch ms of the last managed dispatch, shared by all instances. */
    const dispatchWrites = new Map<string, number>()

    async function recordDispatch(sessionID: string): Promise<void> {
      const now = Date.now()
      if (now - (dispatchWrites.get(sessionID) ?? 0) < 10_000) return
      dispatchWrites.set(sessionID, now)
      try {
        const current = ((await ctx.storage.get(DISPATCH_KEY)) as Record<string, number> | undefined) ?? {}
        current[sessionID] = now
        await ctx.storage.set(DISPATCH_KEY, current as never)
      } catch {
        // Recording is best-effort; the pause still works from the ledger.
      }
    }

    async function readDispatch(): Promise<[string, number][]> {
      try {
        const value = (await ctx.storage.get(DISPATCH_KEY)) as Record<string, number> | undefined
        if (!value || typeof value !== "object") return []
        return Object.entries(value).filter((entry): entry is [string, number] => typeof entry[1] === "number")
      } catch {
        return []
      }
    }

    /** Any instance can flag "the quota is really gone"; the owner performs the pause. */
    async function requestPause(): Promise<void> {
      try {
        await ctx.storage.set(PAUSE_REQUEST_KEY, Date.now() as never)
      } catch {}
    }

    async function takePauseRequest(): Promise<number | undefined> {
      try {
        const value = (await ctx.storage.get(PAUSE_REQUEST_KEY)) as number | undefined
        if (typeof value !== "number") return undefined
        await ctx.storage.remove(PAUSE_REQUEST_KEY)
        return value
      } catch {
        return undefined
      }
    }

    async function readStoppedLedger(): Promise<StoppedEntry[]> {
      try {
        const current = (await ctx.storage.get(STOPPED_KEY)) as StoppedEntry[] | undefined
        return Array.isArray(current)
          ? current.filter((entry) => entry && typeof entry.sessionID === "string")
          : []
      } catch {
        return []
      }
    }

    /** Number of sessions that /watchdog-on would have to continue. */
    async function pendingResumeCount(): Promise<number> {
      // Read storage directly (not the 1.5s readState cache): a command may run
      // immediately after a pause persisted the stopped list.
      let fresh: WatchdogState | undefined
      try {
        fresh = (await ctx.storage.get(STORAGE_KEY)) as WatchdogState | undefined
      } catch {
        fresh = state
      }
      const ids = new Set<string>()
      for (const entry of fresh?.stoppedSessions ?? []) ids.add(entry.sessionID)
      for (const sessionID of fresh?.resumeQueue ?? []) ids.add(sessionID)
      if (fresh?.resumeActive) ids.add(fresh.resumeActive)
      for (const entry of await readStoppedLedger()) ids.add(entry.sessionID)
      return ids.size
    }

    async function readControl(): Promise<WatchdogControl | undefined> {
      try {
        const value = (await ctx.storage.get(CONTROL_KEY)) as Partial<WatchdogControl> | undefined
        if (!value || typeof value !== "object") return undefined
        if (value.desiredMode !== "ok" && value.desiredMode !== "disabled") return undefined
        if (typeof value.at !== "number" || typeof value.requestID !== "string") return undefined
        return value as WatchdogControl
      } catch {
        return undefined
      }
    }

    /**
     * Writes a control request. Any instance may do this; it never touches the
     * owner's state, heartbeat, windows or dispatch map.
     */
    async function writeControl(desiredMode: WatchdogControl["desiredMode"], pendingResume = false): Promise<WatchdogControl> {
      const control: WatchdogControl = {
        desiredMode,
        at: Date.now(),
        requestID: randomUUID(),
        ...(pendingResume ? { pendingResume: true } : {}),
      }
      await ctx.storage.set(CONTROL_KEY, control as never)
      log(`control written: ${desiredMode}${pendingResume ? " (pending resume)" : ""} by instance ${instanceID}`)
      return control
    }

    /**
     * Applies a pending manual request. Only the owner calls this. The request
     * id is persisted with the state so a stale copy cannot replay an old on/off
     * after a plugin reload.
     */
    async function applyControl(): Promise<WatchdogControl["desiredMode"] | undefined> {
      const control = await readControl()
      if (!control || control.requestID === state.lastControlID) return undefined
      state.lastControlID = control.requestID
      state.lastControlAt = control.at
      if (control.desiredMode === "disabled") {
        const abandoned = new Set<string>()
        for (const entry of state.stoppedSessions) abandoned.add(entry.sessionID)
        for (const sessionID of state.resumeQueue ?? []) abandoned.add(sessionID)
        if (state.resumeActive) abandoned.add(state.resumeActive)
        for (const entry of await readStoppedLedger()) abandoned.add(entry.sessionID)

        state.mode = "disabled"
        state.pausedAt = undefined
        state.recheckAt = undefined
        state.pauseCause = undefined
        state.lastError = undefined
        state.stoppedSessions = []
        state.resumeQueue = []
        state.resumeActive = undefined
        state.resumeActiveAt = undefined
        state.pendingResume = false
        resumeAttempts.clear()
        try {
          // /watchdog-off means "stop managing": do not let an old ledger
          // resurrect sessions after the user explicitly turned it off.
          await ctx.storage.set(STOPPED_KEY, [])
          await ctx.storage.remove(PAUSE_REQUEST_KEY)
        } catch {}
        await persist()
        await announceFresh()
        log(`CONTROL: disabled by ${control.requestID}; abandoned ${abandoned.size} pending session(s)`)
        if (abandoned.size > 0) {
          void recordEvent("control", undefined, `手动停用监控，放弃续跑 ${abandoned.size} 个会话`)
        }
        return "disabled"
      }

      state.mode = "ok"
      state.pausedAt = undefined
      state.recheckAt = undefined
      state.lastError = undefined
      // The command decided this from the current stopped/ledger lists; do not
      // keep a stale true from an earlier request.
      state.pendingResume = Boolean(control.pendingResume)
      await persist()
      await announceFresh()
      log(`CONTROL: enabled by ${control.requestID}${control.pendingResume ? " (pending resume)" : ""}`)
      return "ok"
    }

    /**
     * Appends one line to the stop/resume history and refreshes the static
     * report, so the side-panel button always opens an up-to-date page.
     */
    async function recordEvent(kind: WatchdogEvent["kind"], sessionID?: string, detail?: string): Promise<void> {
      let title: string | undefined
      if (sessionID) {
        try {
          const info = (await ctx.session.get({ sessionID })) as { title?: string } | undefined
          title = typeof info?.title === "string" ? info.title : undefined
        } catch {
          // A deleted session has no title; the id alone is enough.
        }
      }
      const event: WatchdogEvent = { at: Date.now(), kind, sessionID, title, detail }
      try {
        if (!logDirReady) {
          mkdirSync(dirname(EVENTS_FILE), { recursive: true })
          logDirReady = true
        }
        appendFileSync(EVENTS_FILE, `${JSON.stringify(event)}\n`)
      } catch (error) {
        log(`event log write failed: ${error instanceof Error ? error.message : String(error)}`)
      }
      writeReport()
    }

    /**
     * Append-only record of a session that has to be resumed later. It is stored
     * under its own key the moment the session is stopped, because the main
     * state object can be lost when the server reloads plugins (or when an older
     * instance overwrites it).
     */
    async function recordStopped(sessionID: string, at = Date.now()): Promise<void> {
      if (!state.stoppedSessions.some((entry) => entry.sessionID === sessionID)) {
        state.stoppedSessions.push({ sessionID, stoppedAt: at })
      }
      try {
        const current = (await ctx.storage.get(STOPPED_KEY)) as StoppedEntry[] | undefined
        const ledger = Array.isArray(current) ? current : []
        if (!ledger.some((entry) => entry.sessionID === sessionID)) {
          ledger.push({ sessionID, stoppedAt: at })
          await ctx.storage.set(STOPPED_KEY, JSON.parse(JSON.stringify(ledger)))
        }
      } catch (error) {
        log(`stopped ledger write failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }

    /** Reads and clears the append-only resume ledger. */
    async function takeStoppedLedger(): Promise<StoppedEntry[]> {
      try {
        const current = (await ctx.storage.get(STOPPED_KEY)) as StoppedEntry[] | undefined
        const ledger = Array.isArray(current)
          ? current.filter((entry) => entry && typeof entry.sessionID === "string")
          : []
        await ctx.storage.set(STOPPED_KEY, [])
        return ledger
      } catch (error) {
        log(`stopped ledger take failed: ${error instanceof Error ? error.message : String(error)}`)
        return []
      }
    }

    /**
     * Stops polling without giving up the hook/RPC registrations. OpenCode keeps
     * a single registration slot per plugin id, first come first served, and the
     * instance that got the slot keeps it: disposing here would leave the plugin
     * with no guard at all (and no RPC route), which is exactly what happened
     * after every reload.
     */
    function goDormant(reason: string): void {
      if (retired) return
      retired = true
      log(`instance ${instanceID} dormant: ${reason}`)
      if (pollTimer) clearInterval(pollTimer)
      pollTimer = undefined
      try {
        queue.dispose()
      } catch {}
    }

    /**
     * The lease is incumbent-first: whoever holds it keeps it until the heartbeat
     * goes stale, because the hook registration cannot be moved to another
     * instance. The holder is the only one whose hooks are actually invoked, so
     * it must also be the only one that polls and persists.
     */
    async function ensureOwner(): Promise<boolean> {
      if (retired) return false
      try {
        const storedState = (await ctx.storage.get(STORAGE_KEY)) as WatchdogState | undefined
        const owner = storedState?.owner
        const beat = storedState?.ownerBeatAt ?? 0
        const sameBuild = storedState?.ownerVersion === LEASE_VERSION
        if (owner && owner !== instanceID && sameBuild && Date.now() - beat < LEASE_MS) {
          goDormant(`superseded by instance ${owner}`)
          return false
        }
      } catch {
        // A failed read must never stop the watchdog.
      }
      const alreadyOwner = state.owner === instanceID
      state.owner = instanceID
      state.ownerBeatAt = Date.now()
      state.ownerVersion = LEASE_VERSION
      if (!alreadyOwner) log(`instance ${instanceID} took the lease (owner version ${LEASE_VERSION})`)
      return true
    }

    // Live status for the desktop GUI / TUI. Registration is best-effort: an
    // environment without RPC support keeps the watchdog fully functional.
    let rpcRegistration: Awaited<ReturnType<typeof registerRpc>> | undefined
    void ensureCompanion(ctx as never, options.companion).then((note) => log(`companion: ${note}`))
    let pollTimer: ReturnType<typeof setInterval> | undefined
    /** Dormant instances use this to notice that the owner disappeared. */
    let wakeTimer: ReturnType<typeof setInterval> | undefined
    let hookRegistrations: { dispose(): Promise<void> }[] = []
    async function registerRpc() {
      return ctx.rpc.register(WatchdogRpc, {
        status: async () => buildStatus(await readState(true)),
        report: async () => writeReport(),
        queueList: async () => {
          // The route may be answered by a non-owner instance; read the queue
          // from storage so the panel never shows a stale copy.
          await queue.syncFromStorage()
          const fresh = await readState(true)
          return { ...queue.snapshot(), mode: fresh?.mode ?? state.mode }
        },
        queueAdd: async (input: unknown) => {
          const { text, sessionID } = input as { text: string; sessionID: string }
          await queue.add(text, sessionID)
          return queue.snapshot()
        },
        queueUpdate: async (input: unknown) => {
          const { taskID, text, sessionID } = input as { taskID: string; text: string; sessionID: string }
          await queue.update(taskID, text, sessionID)
          return queue.snapshot()
        },
        queueRemove: async (input: unknown) => {
          const { taskID, sessionID } = input as { taskID: string; sessionID: string }
          await queue.remove(taskID, sessionID)
          return queue.snapshot()
        },
        queueClearExecuted: async (input: unknown) => {
          const { sessionID } = input as { sessionID: string }
          await queue.clearExecuted(sessionID)
          return queue.snapshot()
        },
        queueRunNow: async (input: unknown) => {
          const { taskID, sessionID } = input as { taskID?: string; sessionID: string }
          await queue.runNow(taskID, sessionID)
          return queue.snapshot()
        },
        queueSetAuto: async (input: unknown) => {
          const { enabled, durationMs } = input as { enabled: boolean; durationMs?: number | null }
          await queue.setAuto(enabled, durationMs ?? undefined)
          return queue.snapshot()
        },
        queueSetIdle: async (input: unknown) => {
          const payload = (input ?? {}) as { enabled?: boolean; start?: string; end?: string }
          await queue.setIdle({
            enabled: payload.enabled,
            start: payload.start,
            end: payload.end,
          })
          return queue.snapshot()
        },
      })
    }
    function announce(): void {
      if (!rpcRegistration) return
      void rpcRegistration.events.emit("updated", buildStatus()).catch((error) => {
        log(`rpc event emit failed: ${error instanceof Error ? error.message : String(error)}`)
      })
    }
    /** Emits the status read from storage, for commands served by a dormant instance. */
    async function announceFresh(): Promise<void> {
      if (!rpcRegistration) return
      try {
        await rpcRegistration.events.emit("updated", buildStatus(await readState(true)))
      } catch (error) {
        log(`rpc event emit failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    function announceQueue(): void {
      if (!rpcRegistration) return
      void rpcRegistration.events.emit("queueUpdated", queue.snapshot()).catch((error) => {
        log(`rpc queue event emit failed: ${error instanceof Error ? error.message : String(error)}`)
      })
    }

    // ------------------------------------------------------------- task queue

    const queue = createQueue(
      {
        load: async () =>
          (await ctx.storage.get(QUEUE_STORAGE_KEY)) as
            | {
                tasks?: QueueTask[]
                autoExecute?: boolean
                autoUntil?: number
                idleEnabled?: boolean
                idleStart?: string
                idleEnd?: string
              }
            | undefined,
        save: async (value) => {
          await ctx.storage.set(QUEUE_STORAGE_KEY, JSON.parse(JSON.stringify(value)))
        },
        resolveSession: async (sessionID) => {
          try {
            const info = await ctx.session.get({ sessionID })
            return { title: info?.title, directory: info?.location?.directory }
          } catch {
            return undefined
          }
        },
        prompt: async (sessionID, text) => {
          await ensureHandoverModel(sessionID)
          await ctx.session.prompt({ sessionID, text })
        },
        interrupt: async (sessionID) => {
          await ctx.session.interrupt({ sessionID, resume: false })
        },
        getSessionInfo: async (sessionID) => {
          try {
            const info = await ctx.session.get({ sessionID })
            return {
              idleAt: info?.time?.idle,
              busyAt: info?.time?.busy,
              outcome: info?.outcome,
            }
          } catch {
            return undefined
          }
        },
        getMode: () => (state.mode === "paused" && readHandoverFile().active ? "ok" : state.mode),
        // While the watchdog is resuming quota-stopped sessions, queued tasks
        // wait: the resumed sessions come first.
        isResuming: () => (state.resumeQueue?.length ?? 0) > 0 || Boolean(state.resumeActive),
        isHandover: () => readHandoverFile().active,
        onChange: () => announceQueue(),
        log: (message) => log(message),
      },
      {
        maxTaskMinutes: options.maxTaskMinutes,
        dispatchIntervalMs: options.dispatchIntervalMs,
        idleEnabled: options.idleAutoExecute,
        idleStart: options.idleStart,
        idleEnd: options.idleEnd,
      },
    )

    let cachedKey: { key: string; at: number } | undefined
    async function resolveApiKey(): Promise<string> {
      if (cachedKey && Date.now() - cachedKey.at < 10 * 60_000) return cachedKey.key
      let key: string | undefined
      try {
        const connection = await ctx.integration.connection.active(options.integrationID)
        if (connection) {
          const value: unknown = await ctx.integration.connection.resolve(connection)
          if (typeof value === "string") key = value
          else if (value && typeof value === "object" && typeof (value as { key?: unknown }).key === "string") {
            key = (value as { key: string }).key
          }
        }
      } catch (error) {
        log(`credential lookup via integration API failed: ${error instanceof Error ? error.message : String(error)}`)
      }
      if (!key) {
        const fromEnv = process.env[options.apiKeyEnv]
        if (typeof fromEnv === "string" && fromEnv.length > 0) key = fromEnv
      }
      if (!key) throw new Error(`no MiniMax credential: integration "${options.integrationID}" and ${options.apiKeyEnv} both unavailable`)
      cachedKey = { key, at: Date.now() }
      return key
    }

    /**
     * Explains why the tasks are paused. The recovery hint must name the right
     * command: /watchdog-off disables the watchdog and abandons the pending
     * resume list, so it must never be advertised as "resume now" — that is
     * /watchdog-on.
     */
    function pauseReasonMessage(evaluation: Evaluation, cause?: "threshold" | "quota-error"): string {
      // The reset time may live in another instance's state, so fall back to
      // the evaluation and the last known window reset instead of printing
      // "未知".
      const reset = evaluation.nextResetAt ?? state.recheckAt ?? nextWindowResetAt(Date.now())
      const effectiveCause = cause ?? state.pauseCause ?? "threshold"
      // Name the window that actually crossed its threshold: the 5h window and
      // the weekly window can have different limits and different reset times.
      const windowState = evaluation.breachedWindow
        ? evaluation.windowStates?.find((item) => item.window === evaluation.breachedWindow)
        : undefined
      const windowName = evaluation.breachedWindow
        ? (WINDOW_LABELS[evaluation.breachedWindow] ?? evaluation.breachedWindow)
        : undefined
      const used = evaluation.usedPercent
      const quotaPart =
        effectiveCause === "quota-error"
          ? // The percentage threshold was not reached; the upstream itself
            // rejected the request. Printing "已用 54%（阈值 95%）" would look
            // self-contradictory and hide the real cause.
            "MiniMax 返回额度不足错误（上游已拒绝请求），已自动停止所有任务以避免继续消耗额度"
          : windowState
            ? windowState.thresholdUsed > 0
              ? `MiniMax ${windowName}额度已用 ${windowState.usedPercent}%（阈值 ${windowState.thresholdUsed}%）`
              : `MiniMax ${windowName}额度已用尽（剩余 0%，该窗口未设上限但额度已用光）`
            : typeof used === "number"
              ? `MiniMax 额度已用 ${used}%（阈值 ${options.stopPercentUsed}%）`
              : `MiniMax 额度已达阈值 ${options.stopPercentUsed}%`
      return `${quotaPart}，已自动停止所有任务。预计 ${formatWhen(reset)} 额度窗口刷新后自动恢复（额度若提前恢复，例如升级套餐，也会立即自动继续）；如需立即恢复请执行 /watchdog-on（会先复查额度再续跑被停止的会话）。/watchdog-off 是彻底停用监控并放弃续跑，不要用它来恢复。`
    }

    /**
     * Upper bound for parallel sub-tasks advised after a rate limit.
     * MiniMax does not expose the concurrency limit via the remains API, so this
     * is a configured hint. Default 1 (fully serial).
     */
    function parallelLimitCap(): number {
      const configured = options.maxParallelSubtasks
      return typeof configured === "number" && Number.isFinite(configured) ? Math.max(1, Math.floor(configured)) : 1
    }

    function rateLimitMessage(detail?: { message?: string; parallelLimit?: number; cooldownUntil?: number }): string {
      const parallel = Math.max(1, detail?.parallelLimit ?? parallelLimitCap())
      const cooldown = detail?.cooldownUntil ? formatWhen(detail.cooldownUntil) : `${Math.round((options.rateLimitCooldownMs ?? 30_000) / 1000)} 秒后`
      const reason = detail?.message ? `（${detail.message}）` : ""
      const rule =
        parallel <= 1
          ? "同一时刻只允许 1 个子任务（完全串行，不要并行派发）"
          : `同一时刻最多 ${parallel} 个子任务`
      return `MiniMax Token Plan 速率/并发限制${reason}。当前订阅额度可能仍有剩余，这不是额度耗尽。请继续任务，但调整执行策略：暂停新增并行子任务，改为串行编排；${rule}。请等待至 ${cooldown} 再重试刚失败的步骤，不要重复已完成的改动。`
    }

    /** Earliest future reset known from the last quota snapshot, if any. */
    function nextWindowResetAt(now: number): number | undefined {
      const resets = (state.lastWindows ?? [])
        .map((window) => window.resetsAt)
        .filter((value): value is number => typeof value === "number" && value > now)
      return resets.length > 0 ? Math.min(...resets) : undefined
    }

    /** Margin (in percentage points) required to lift a pause before its re-check. */
    function earlyResumeMargin(): number {
      const configured = options.earlyResumeMarginPercent
      return typeof configured === "number" && Number.isFinite(configured) ? Math.max(0, configured) : 5
    }

    /**
     * True when a fresh poll proves the quota really came back, so waiting for
     * the scheduled re-check would waste time. Upgrading the plan (or having
     * MiniMax reset the window) restores the quota mid-window; the stored
     * recheckAt still points at the old, now irrelevant reset time.
     *
     * Only a threshold pause qualifies. A "quota-error" pause happened because
     * the upstream rejected a request while the percentage still looked healthy,
     * so trusting that same percentage again would just flap between the two.
     */
    function recoveredEarly(evaluation: Evaluation): boolean {
      // A missing cause is a threshold pause from an older state layout (or a
      // takeover that predates the field being copied); only an explicit
      // quota-error pause must be excluded.
      if (state.pauseCause === "quota-error") return false
      if (evaluation.status !== "ok") return false
      // Judge the window that caused the pause: its own threshold is what
      // matters, and the other window may still be (nearly) exhausted.
      const pausedWindow = state.pausedWindow
      const pausedState = pausedWindow
        ? evaluation.windowStates?.find((item) => item.window === pausedWindow)
        : undefined
      if (pausedState) {
        // A window paused because it ran completely dry (threshold 0, 0% left)
        // has no configured threshold; treat it as 100% so a restored quota
        // still clears the usual margin instead of needing a negative one.
        const limit = isThresholdEnabled(pausedState.thresholdUsed) ? pausedState.thresholdUsed : 100
        return pausedState.usedPercent <= limit - earlyResumeMargin()
      }
      const used = evaluation.usedPercent
      if (typeof used !== "number") return false
      return used <= options.stopPercentUsed - earlyResumeMargin()
    }

    async function pause(evaluation: Evaluation, cause: "threshold" | "quota-error" = "threshold"): Promise<void> {
      const now = Date.now()
      state.mode = "paused"
      state.pausedAt = now
      state.pauseCause = cause
      // Which window crossed its threshold: the pause message and the early
      // resume check work on that window, not on the worst one.
      state.pausedWindow = evaluation.breachedWindow
      // A quota error may arrive before the first poll, so there is no
      // nextResetAt; use the last known window reset rather than re-checking
      // every minute against an already exhausted window.
      state.recheckAt =
        evaluation.nextResetAt ?? nextWindowResetAt(now) ?? now + Math.max(options.pollMs, 15_000)
      // Include the append-only ledger: a quota error may have been recorded by
      // another instance whose write has not reached this instance's state yet.
      // Otherwise a session that is already waiting for resume would be
      // interrupted a second time when /watchdog-on re-pauses.
      const ledger = await readStoppedLedger()
      const stopped = new Set(
        [...state.stoppedSessions, ...ledger].map((entry) => entry.sessionID),
      )
      // Live sessions come from the shared dispatch key, not from this
      // instance's memory: the hooks that record dispatches may be served by a
      // different plugin instance.
      const dispatched = await readDispatch()
      const live = dispatched
        .filter(([sessionID, at]) => now - at <= options.interruptWindowMs && !stopped.has(sessionID))
        .map(([sessionID]) => sessionID)
      for (const sessionID of live) {
        try {
          await ctx.session.interrupt({ sessionID, resume: false })
          await recordStopped(sessionID, now)
          void recordEvent("stopped", sessionID, "额度达到阈值，已中断该会话")
          log(`interrupted session ${sessionID}`)
        } catch (error) {
          log(`interrupt ${sessionID} failed: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      void recordEvent(
        "paused",
        undefined,
        `已用 ${evaluation.usedPercent}%，预计 ${formatWhen(state.recheckAt)} 窗口刷新后自动恢复`,
      )
      await persist()
      announce()
      log(`PAUSED: ${pauseReasonMessage(evaluation, cause)} [live sessions interrupted: ${live.length}]`)
    }

    /**
     * Sends the resume prompt to the next session of the resume chain. Only one
     * session is resumed at a time; the chain advances when that session goes
     * idle (or when it stays silent for too long).
     */
    async function advanceResumeChain(): Promise<void> {
      if (!options.autoResume) {
        if ((state.resumeQueue?.length ?? 0) > 0 || state.resumeActive) {
          state.resumeQueue = []
          state.resumeActive = undefined
          state.resumeActiveAt = undefined
          await persist()
        }
        return
      }
      if (state.mode !== "ok") return
      if (state.resumeActive) return
      const queue = state.resumeQueue ?? []
      // A companion plugin (deepseek-failover) may be driving some sessions while
      // it holds them; prompting those here would double-drive the same session.
      // Skip them and keep them queued until the companion hands them back.
      const held = options.companion?.enabled === false ? new Set<string>() : companionSessions()
      const index = queue.findIndex((sessionID) => !held.has(sessionID))
      if (index < 0) return
      const next = queue[index]
      state.resumeActive = next
      state.resumeActiveAt = Date.now()
      state.resumeQueue = queue.filter((_, position) => position !== index)
      await persist()
      const text = options.resumeText ?? DEFAULT_RESUME_TEXT
      try {
        await ctx.session.prompt({ sessionID: next, text })
        resumeAttempts.delete(next)
        log(`re-prompted session ${next} (${(state.resumeQueue ?? []).length} left in resume chain)`)
        void recordEvent("resume-sent", next, "已自动发送「继续」，恢复该会话的任务")
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        log(`re-prompt ${next} failed: ${message}`)
        void recordEvent("resume-failed", next, `「继续」发送失败：${message}`)
        // Never lose the session: put it back at the end of the queue and try
        // again later (a few attempts max).
        const attempts = (resumeAttempts.get(next) ?? 0) + 1
        resumeAttempts.set(next, attempts)
        state.resumeActive = undefined
        state.resumeActiveAt = undefined
        if (attempts < 3) {
          state.resumeQueue = [...(state.resumeQueue ?? []), next]
          log(`re-queued session ${next} for a later retry (attempt ${attempts})`)
        } else {
          resumeAttempts.delete(next)
          log(`giving up on session ${next} after ${attempts} attempts`)
        }
        await persist()
      }
    }

    async function resume(): Promise<void> {
      // Union both sources: the in-memory list and the append-only ledger. A
      // plugin reload can lose the former, a stale instance can overwrite the
      // latter's parent state — together they survive both.
      const ledger = await takeStoppedLedger()
      const pending = new Set(state.resumeQueue ?? [])
      const ids = [...(state.resumeQueue ?? [])]
      for (const entry of [...state.stoppedSessions, ...ledger]) {
        if (!pending.has(entry.sessionID)) {
          pending.add(entry.sessionID)
          ids.push(entry.sessionID)
        }
      }
      state.mode = "ok"
      state.pausedAt = undefined
      state.recheckAt = undefined
      state.pauseCause = undefined
      state.pausedWindow = undefined
      state.stoppedSessions = []
      state.resumeQueue = ids
      state.resumeActive = undefined
      state.resumeActiveAt = undefined
      state.pendingResume = false
      // A session that was stopped again gets a fresh retry budget.
      for (const sessionID of ids) resumeAttempts.delete(sessionID)
      await persist()
      announce()
      log(`RESUMED: quota recovered (${state.lastWorstPercentRemaining ?? "?"}% remaining); ${ids.length} session(s) to continue`)
      void recordEvent(
        "resumed",
        undefined,
        `额度已恢复（剩余 ${state.lastWorstPercentRemaining ?? "?"}%），待继续 ${ids.length} 个会话`,
      )
      // Resumed sessions come first; queued tasks wait for the chain to finish.
      await advanceResumeChain()
    }

    async function tick(): Promise<void> {
      if (retired) return
      if (!(await ensureOwner())) return
      // Apply a manual on/off before anything else: /watchdog-on must wake the
      // owner even when its in-memory mode was still "disabled".
      const applied = await applyControl()
      if (state.mode === "disabled") {
        // A disabled owner still has to refresh its heartbeat, otherwise every
        // dormant instance takes the lease over every LEASE_MS (3 minutes).
        // applyControl() already persisted when it applied a new "disabled".
        if (applied !== "disabled") await persist()
        return
      }
      // A quota error reported to another instance's retry hook is turned into a
      // real pause here, where the timers and the resume chain live.
      const requested = await takePauseRequest()
      if (requested !== undefined && state.mode === "ok") {
        await pause(
          {
            status: "exhausted",
            usedPercent: state.lastWorstPercentRemaining !== undefined ? 100 - state.lastWorstPercentRemaining : options.stopPercentUsed,
            worstPercentRemaining: state.lastWorstPercentRemaining,
            rows: [],
            windowStates: [],
            breachedWindow: undefined,
            nextResetAt: state.recheckAt,
          },
          // The upstream returned a quota error while the percentage was still
          // below the threshold: that is the real cause of this pause.
          "quota-error",
        )
        return
      }
      const now = Date.now()
      for (const [sessionID, at] of lastDispatch) {
        if (now - at > 60 * 60_000) lastDispatch.delete(sessionID)
      }
      // Persist the dispatch map so a plugin re-init does not lose it.
      await persist()
      let evaluation: Evaluation
      try {
        const apiKey = await resolveApiKey()
        const snapshot = await fetchMiniMaxQuota({ apiKey, endpoint, timeoutMs: options.timeoutMs })
        evaluation = evaluateQuota(snapshot, {
          windows: options.windows,
          stopPercentUsed: options.stopPercentUsed,
          windowThresholds,
          nowMs: Date.now(),
        })
        state.lastCheckMs = Date.now()
        state.lastError = undefined
        state.lastWorstPercentRemaining = evaluation.worstPercentRemaining
        lastEvaluation = evaluation
        // Which models have used up their share of the shared pool. The blocks
        // are recomputed on every poll, so a lifted budget frees the model
        // again without any manual action.
        state.modelBlocks = evaluateModelBlocks(evaluation)
        // Persist the window snapshot so any instance can answer the status RPC
        // with the same numbers (a stale in-memory copy is what made the panel
        // flicker between 0% and 10%).
        state.lastWindows = windowsPayload()
      } catch (error) {
        state.lastError = error instanceof Error ? error.message : String(error)
        log(`poll failed: ${state.lastError}`)
        await persist()
        announce()
        return
      }
      if (evaluation.status === "unknown") {
        log("no comparable quota data (no rows with a percentage); skipping")
        announce()
        return
      }
      if (state.mode !== "paused" && evaluation.status === "exhausted") {
        await pause(evaluation)
        return
      }
      if (state.mode === "ok" && state.pendingResume && evaluation.status !== "exhausted") {
        // /watchdog-on was requested while sessions were waiting. The quota is
        // confirmed healthy, so continue them now (resume() clears the flag).
        await resume()
        return
      }
      announce()
      if (state.mode === "paused") {
        const recheck = state.recheckAt ?? 0
        // A plan upgrade (or a manual reset) can restore the quota long before
        // the scheduled window reset. Polling already sees the new numbers, so
        // resume as soon as the usage drop is unambiguous instead of idling for
        // hours until recheckAt.
        const early = now < recheck && recoveredEarly(evaluation)
        if (now < recheck && !early) return
        if (evaluation.status === "exhausted") {
          // Still below threshold: wait for the next window reset (e.g. weekly).
          state.recheckAt = evaluation.nextResetAt ?? now + Math.max(options.pollMs, 15_000)
          await persist()
          announce()
          log(`still exhausted after reset; next re-check ${formatWhen(state.recheckAt)}`)
          return
        }
        if (early) {
          log(
            `quota recovered before the scheduled re-check (${formatWhen(recheck)}): ${evaluation.usedPercent}% used, resuming now`,
          )
        }
        await resume()
      }
      // A resumed session that never goes idle must not block the queue forever.
      if (state.resumeActive && state.resumeActiveAt && Date.now() - state.resumeActiveAt > options.resumeTimeoutMs) {
        log(`resume of session ${state.resumeActive} timed out; continuing with the next one`)
        state.resumeActive = undefined
        state.resumeActiveAt = undefined
        await persist()
        await advanceResumeChain()
      }
      // A session whose re-prompt failed earlier is retried here: the quota is
      // already back to normal, so resume() will not run again on its own.
      if (state.mode === "ok" && (state.resumeQueue?.length ?? 0) > 0 && !state.resumeActive) {
        await advanceResumeChain()
      }
    }

    // Incumbent-first election. OpenCode cannot move a hook/RPC registration
    // between instances, so the instance that owns the registration slot must
    // stay the owner: a newer instance only takes over when the heartbeat has
    // gone stale (i.e. the previous process is really gone).
    let isOwner = false
    try {
      const current = (await ctx.storage.get(STORAGE_KEY)) as WatchdogState | undefined
      const beat = current?.ownerBeatAt ?? 0
      const taken =
        Boolean(current?.owner) &&
        current?.ownerVersion === LEASE_VERSION &&
        Date.now() - beat < LEASE_MS
      if (!taken) {
        state.owner = instanceID
        state.ownerBeatAt = Date.now()
        state.ownerVersion = LEASE_VERSION
        await persist()
        // Give a concurrent starter the chance to overwrite us: the last writer
        // wins, so only one instance comes out of the race as the owner.
        await new Promise((resolve) => setTimeout(resolve, 150))
        const reread = (await ctx.storage.get(STORAGE_KEY)) as WatchdogState | undefined
        isOwner = reread?.owner === instanceID
      }
    } catch (error) {
      log(`lease election failed: ${error instanceof Error ? error.message : String(error)}`)
      isOwner = true
    }

    if (isOwner) {
      pollTimer = setInterval(() => void tick().catch((error) => log(`tick error: ${error instanceof Error ? error.message : String(error)}`)), options.pollMs)
      void tick().catch((error) => log(`first tick error: ${error instanceof Error ? error.message : String(error)}`))
    } else {
      // Dormant: still register the hooks (they are storage-driven, so they are
      // correct either way) but do not poll, persist or dispatch. If the owner
      // disappears (server restart), take the lease over.
      retired = true
      log(`instance ${instanceID} dormant: another instance holds the lease`)
      wakeTimer = setInterval(() => {
        void (async () => {
          try {
            const current = (await ctx.storage.get(STORAGE_KEY)) as WatchdogState | undefined
            const beat = current?.ownerBeatAt ?? 0
            if (current?.owner && current?.ownerVersion === LEASE_VERSION && Date.now() - beat < LEASE_MS) return
            if (wakeTimer) clearInterval(wakeTimer)
            wakeTimer = undefined
            log(`instance ${instanceID} taking over the lease (previous owner is gone)`)
            if (current && typeof current.mode === "string") {
              state.mode = current.mode
              state.pausedAt = current.pausedAt
              state.recheckAt = current.recheckAt
              // pauseCause decides whether a pause may be lifted early, so a
              // takeover must carry it over; dropping it silently turns every
              // pause into "unknown cause".
              state.pauseCause = current.pauseCause
              // The paused window decides which threshold the early-resume check
              // uses and which reset time the pause message shows.
              state.pausedWindow = current.pausedWindow
              state.modelBlocks = Array.isArray(current.modelBlocks) ? current.modelBlocks : []
              state.stoppedSessions = Array.isArray(current.stoppedSessions) ? current.stoppedSessions : []
              state.resumeQueue = Array.isArray(current.resumeQueue) ? current.resumeQueue : []
              state.lastWorstPercentRemaining = current.lastWorstPercentRemaining
              state.lastCheckMs = current.lastCheckMs
              state.lastError = current.lastError
              state.lastWindows = Array.isArray(current.lastWindows) ? current.lastWindows : state.lastWindows
              state.pendingResume = current.pendingResume ?? false
              // Never replay a manual on/off that the previous owner already applied.
              state.lastControlID = current.lastControlID
            }
            state.owner = instanceID
            state.ownerBeatAt = Date.now()
            state.ownerVersion = LEASE_VERSION
            retired = false
            await persist()
            await queue.init()
            pollTimer = setInterval(
              () => void tick().catch((error) => log(`tick error: ${error instanceof Error ? error.message : String(error)}`)),
              options.pollMs,
            )
            void tick().catch((error) => log(`tick error: ${error instanceof Error ? error.message : String(error)}`))
          } catch (error) {
            log(`lease takeover failed: ${error instanceof Error ? error.message : String(error)}`)
          }
        })()
      }, 20_000)
    }

    try {
      rpcRegistration = await registerRpc()
      log("rpc registered (live status + task queue available)")
    } catch (error) {
      log(`rpc registration unavailable: ${error instanceof Error ? error.message : String(error)}`)
    }
    if (isOwner) {
      await queue.init()
    } else {
      // Never persist here: a dormant copy would overwrite the owner's queue.
      await queue.syncFromStorage()
    }

    // Block managed (MiniMax) model dispatches while paused. Recorded dispatches
    // also feed the live-session detection used by pause(); non-matching models
    // (e.g. other providers or the OpenCode free MiniMax pool) are never touched.
    const kinds = ["context", "compaction", "generate", "title"] as const
    hookRegistrations = []
    for (const kind of kinds) {
      hookRegistrations.push(
        await ctx.session.hook(kind, async (event: { sessionID: string; model?: { providerID: string; id: string } }) => {
          if (matchesModelFilter(event.model)) {
            // Shared key: the instance that records may not be the one that pauses.
            void recordDispatch(event.sessionID)
            // Read from storage — the pause may have been decided by another
            // plugin instance, and this instance's memory may be stale.
            const fresh = await readState()
            if (fresh?.mode === "paused") {
              // This session just got stopped mid-task, so it has to be
              // continued once the quota window refreshes. The ledger is
              // append-only, so any instance can write it safely.
              await recordStopped(event.sessionID)
              void recordEvent("blocked", event.sessionID, "额度暂停中，拦截了新的模型请求")
              const worst = fresh.lastWorstPercentRemaining
              const pausedWindow = fresh.pausedWindow
              const pausedRow = pausedWindow
                ? (fresh.lastWindows ?? []).find((row) => row.window === pausedWindow)
                : undefined
              throw new Error(
                `[quota-watchdog] ${pauseReasonMessage(
                  {
                    status: "exhausted",
                    usedPercent: worst !== undefined ? 100 - worst : options.stopPercentUsed,
                    worstPercentRemaining: worst,
                    rows: [],
                    windowStates: pausedRow
                      ? [
                          {
                            window: pausedRow.window as WindowId,
                            model: pausedRow.model,
                            percentRemaining: pausedRow.percentRemaining ?? 0,
                            usedPercent: pausedRow.usedPercent ?? 0,
                            thresholdUsed: thresholdFor(pausedRow.window as WindowId),
                            breached: true,
                            resetsAt: pausedRow.resetsAt ?? undefined,
                          },
                        ]
                      : [],
                    breachedWindow: pausedWindow,
                    nextResetAt: fresh.recheckAt,
                  },
                  // Read the cause from storage: this hook may be served by a
                  // dormant instance whose memory predates the pause.
                  fresh.pauseCause,
                )}`,
              )
            }
            // Model-scoped budget: the weekly quota is shared by all models, so
            // the plugin splits it. A model that used up its share is blocked
            // on its own — the other models keep running and the watchdog does
            // NOT go into the global paused mode (that would stop everything).
            const block = (fresh?.modelBlocks ?? []).find((item) => matchesPattern(event.model, item.pattern))
            if (block) {
              void recordEvent(
                "blocked",
                event.sessionID,
                `${block.label} 达到${WINDOW_LABELS[block.window] ?? block.window}预算上限（已用 ${block.usedPercent}% / 上限 ${block.thresholdUsed}%），已拦截该模型的请求`,
              )
              throw new Error(modelBlockMessage(block))
            }
          }
          // Busy tracking is model agnostic: a session that is producing model
          // output must not receive a queued task. Only the owner dispatches.
          if (!retired) queue.onSessionBusy(event.sessionID)
        }),
      )
    }
    hookRegistrations.push(
      await ctx.session.hook(
        "retry",
        async (event: {
          sessionID: string
          model?: { providerID: string; id: string }
          error?: QuotaErrorLike
          attempt?: number
          decision: { retry: boolean; delay?: number }
        }) => {
          // The pause may have been decided by another instance; storage wins.
          const fresh = await readState()
          if (fresh?.mode === "paused" && matchesModelFilter(event.model)) {
            event.decision = { retry: false }
            return
          }
          // Distinguish rate/concurrency limits from real quota exhaustion.
          // 2062 "Token Plan 速率限制" can happen while quota remains; pausing
          // globally would be a false stop and gives misleading recovery advice.
          if (!event.model || !matchesModelFilter(event.model)) return
          const kind = classifyProviderError(event.error)
          if (kind === "none" || kind === "overload") return
          event.decision = { retry: false }
          const sessionID = event.sessionID
          const message = event.error?.message ?? "unknown error"

          // A model that used up its budget share cannot do better by
          // retrying: the shared pool is the reason, not a transient failure.
          const block = (fresh?.modelBlocks ?? []).find((item) => matchesPattern(event.model, item.pattern))
          if (block) {
            log(`model ${block.label} is blocked by its budget cap (${block.usedPercent}% >= ${block.thresholdUsed}%)`)
            void recordEvent(
              "blocked",
              sessionID,
              `${block.label} 达到${WINDOW_LABELS[block.window] ?? block.window}预算上限，已停止重试`,
            )
            throw new Error(modelBlockMessage(block))
          }

          if (kind === "rate_limit") {
            // The advised parallelism tightens while a previous rate limit is
            // still cooling down, and relaxes back to the cap afterwards.
            const cap = parallelLimitCap()
            const previous = state.rateLimit
            const previousActive =
              previous !== undefined &&
              typeof previous.cooldownUntil === "number" &&
              previous.cooldownUntil > Date.now()
            const parallelLimit = previousActive
              ? Math.max(1, Math.min(previous.parallelLimit - 1, cap))
              : cap
            const cooldownUntil = Date.now() + Math.max(options.rateLimitCooldownMs ?? 30_000, 15_000)
            state.rateLimit = { at: Date.now(), sessionID, message, parallelLimit, cooldownUntil }
            await persist()
            log(`rate limit in session ${sessionID}: ${message}; parallel<=${parallelLimit} until ${formatWhen(cooldownUntil)}`)
            void recordEvent(
              "blocked",
              sessionID,
              `速率/并发限制(2062)：请串行执行，${parallelLimit <= 1 ? "同一时刻只允许 1 个子任务（完全串行）" : `同一时刻最多 ${parallelLimit} 个子任务`}，${formatWhen(cooldownUntil)} 后重试失败步骤`,
            )
            announce()
            // Do not pause quota watchdog; inform the model/user with actionable guidance.
            throw new Error(`[quota-watchdog] ${rateLimitMessage(state.rateLimit)}`)
          }

          log(`quota exhaustion in session ${sessionID}: ${message}`)
          // The ledger is what guarantees the session is resumed, and it is
          // written by whichever instance happens to serve the hook.
          await recordStopped(sessionID)
          if (!retired) {
            state.mode = "paused"
            state.pausedAt = state.pausedAt ?? Date.now()
            state.recheckAt = Date.now() + Math.max(options.pollMs, 15_000)
            state.lastError = message
            // The percentage threshold was not reached: the upstream itself
            // rejected the request. Say so instead of claiming the quota ran out.
            state.pauseCause = "quota-error"
            state.pausedWindow = undefined
            await persist()
            announce()
          } else {
            await requestPause()
          }
        },
      ),
    )
    hookRegistrations.push(
      await ctx.session.hook("experimental.idle", (event: { sessionID: string }) => {
        if (retired) return
        queue.onSessionIdle(event.sessionID)
        if (state.resumeActive === event.sessionID) {
          state.resumeActive = undefined
          state.resumeActiveAt = undefined
          void persist().then(() => void advanceResumeChain())
        }
      }),
    )

    async function statusText(): Promise<string> {
      // The command may be served by a dormant instance whose memory predates
      // the last on/off; storage is the shared source of truth.
      const snapshot = (await readState(true)) ?? state
      const lines = [
        `**quota-watchdog 状态**`,
        `- 模式: ${snapshot.mode === "ok" ? "监控中" : snapshot.mode === "paused" ? "已暂停任务（额度到达阈值）" : "已停用 (/watchdog-on 开启)"}`,
        `- 监控: ${endpoint === "cn" ? "MiniMax 国内版" : "MiniMax 国际版"}，integration "${options.integrationID}"`,
        `- 阈值: ${options.windows
          .map((window) => {
            const threshold = thresholdFor(window)
            return `${WINDOW_LABELS[window] ?? window} ${threshold > 0 ? `已用 >= ${threshold}%` : "不设上限（用尽即暂停）"}`
          })
          .join("，")}`,
        `- 轮询: 每 ${Math.round(options.pollMs / 1000)} 秒`,
      ]
      if (snapshot.lastWorstPercentRemaining !== undefined) {
        lines.push(`- 最近额度: 剩余 ${snapshot.lastWorstPercentRemaining}%（${formatWhen(snapshot.lastCheckMs)} 查询）`)
      }
      if (snapshot.mode === "paused") {
        lines.push(`- 预计恢复: ${formatWhen(snapshot.recheckAt)}`)
        lines.push(`- 已停止会话: ${(snapshot.stoppedSessions ?? []).length} 个`)
        lines.push(
          snapshot.pauseCause === "quota-error"
            ? "- 暂停原因: 上游返回额度不足错误（用量百分比未达阈值，额度接口可能滞后）"
            : snapshot.pausedWindow
              ? `- 暂停原因: ${WINDOW_LABELS[snapshot.pausedWindow] ?? snapshot.pausedWindow}用量达到阈值`
              : "- 暂停原因: 额度用量达到阈值",
        )
        lines.push("- 立即恢复: 执行 /watchdog-on（会先复查额度再续跑被停止的会话）")
      }
      const blocks = Array.isArray(snapshot.modelBlocks) ? snapshot.modelBlocks : []
      if (blocks.length > 0) {
        for (const block of blocks) {
          lines.push(
            `- 模型预算受限: ${block.label} 已用 ${block.usedPercent}%（上限 ${block.thresholdUsed}%，${WINDOW_LABELS[block.window] ?? block.window}），该模型请求已拦截，其它模型不受影响`,
          )
        }
      }
      if (snapshot.lastError) lines.push(`- 最近错误: ${snapshot.lastError}`)
      return lines.join("\n")
    }

    async function queueText(): Promise<string> {
      try {
        await queue.syncFromStorage()
      } catch {}
      const snapshot = queue.snapshot()
      const lines = [
        `**任务队列**`,
        `- 自动执行: ${snapshot.autoExecute ? "开启" : "关闭"}${snapshot.autoUntil ? `（${formatWhen(snapshot.autoUntil)} 停止派发）` : ""}`,
        `- 闲时自动执行: ${snapshot.idleEnabled ? "开启" : "关闭"}（${snapshot.idleStart} - ${snapshot.idleEnd}${snapshot.idleStart > snapshot.idleEnd ? " 跨 0 点" : ""}，${snapshot.inIdleWindow ? "当前在闲时区间内" : "当前不在闲时区间"}）`,
        `- 待执行: ${snapshot.pending} · 已执行: ${snapshot.executed}${snapshot.running ? ` · 运行中: ${snapshot.running.taskID}` : ""}`,
      ]
      if (snapshot.tasks.length === 0) lines.push(`- （暂无任务）`)
      for (const task of snapshot.tasks) {
        const flag = task.state === "pending" ? "待执行" : "已执行"
        lines.push(`- [${flag}] ${task.sessionTitle || task.sessionID} · ${task.text.replace(/\s+/g, " ").slice(0, 60)}`)
      }
      return lines.join("\n")
    }

    await ctx.command.transform((editor) => {
      editor.add({
        name: "watchdog-status",
        description: "quota-watchdog: show MiniMax quota watchdog state",
        execute: async ({ sessionID }) => {
          const text = await statusText()
          log(`status requested\n${text}`)
          try {
            await ctx.session.synthetic({ sessionID, text })
          } catch (error) {
            log(`synthetic status failed: ${error instanceof Error ? error.message : String(error)}`)
          }
        },
      })
      editor.add({
        name: "watchdog-off",
        description: "quota-watchdog: stop monitoring and unblock tasks",
        execute: async ({ sessionID }) => {
          // This command may be served by a dormant instance. Never write the
          // whole state from here: drop a control request and let the owner
          // apply it on its next tick. Clearing the ledger immediately stops an
          // old pause from resurrecting sessions after an explicit off.
          const pending = await pendingResumeCount()
          const control = await writeControl("disabled")
          // Let the owner see the old ledger while applying the control (for
          // accurate abandonment logging), then clear it here as well so a
          // dormant command takes effect even if the owner is gone.
          if (!retired) await applyControl()
          try {
            await ctx.storage.set(STOPPED_KEY, [])
            await ctx.storage.remove(PAUSE_REQUEST_KEY)
          } catch {}
          resumeAttempts.clear()
          await announceFresh()
          log(
            `disabled by /watchdog-off (instance ${instanceID}, owner=${!retired}, control=${control.requestID}, abandoned=${pending})`,
          )
          void recordEvent("control", undefined, `手动停用监控${pending > 0 ? `，放弃续跑 ${pending} 个会话` : ""}`)
          try {
            await ctx.session.synthetic({
              sessionID,
              text:
                pending > 0
                  ? `quota-watchdog 已停用监控，任务恢复放行。${pending} 个待续跑会话已放弃；如需继续它们，请执行 /watchdog-on 并确认额度可用。`
                  : "quota-watchdog 已停用监控，任务恢复放行。如需重新开启监控，请执行 /watchdog-on。",
            })
          } catch {}
        },
      })
      editor.add({
        name: "watchdog-on",
        description: "quota-watchdog: resume monitoring MiniMax quota",
        execute: async ({ sessionID }) => {
          // Same rule as /watchdog-off: the command instance may be dormant, so
          // it only records intent. If sessions were stopped, the owner checks
          // the quota first and only then continues them.
          const pending = await pendingResumeCount()
          const control = await writeControl("ok", pending > 0)
          try {
            await ctx.storage.remove(PAUSE_REQUEST_KEY)
          } catch {}
          if (!retired) {
            await applyControl()
            void tick().catch((error) => {
              log(`tick after /watchdog-on failed: ${error instanceof Error ? error.message : String(error)}`)
            })
          }
          await announceFresh()
          log(
            `enabled by /watchdog-on (instance ${instanceID}, owner=${!retired}, control=${control.requestID}, pending=${pending})`,
          )
          void recordEvent(
            "control",
            undefined,
            pending > 0 ? `手动开启监控，额度恢复后续跑 ${pending} 个会话` : "手动开启监控",
          )
          try {
            await ctx.session.synthetic({
              sessionID,
              text:
                pending > 0
                  ? `quota-watchdog 已开启监控；复查额度可用后会自动续跑 ${pending} 个被停止的会话。`
                  : "quota-watchdog 已开启，继续监控 MiniMax 额度。",
            })
          } catch {}
        },
      })
      editor.add({
        name: "tasks",
        description: "quota-watchdog: list the task queue",
        execute: async ({ sessionID }) => {
          const text = await queueText()
          log(`queue status requested\n${text}`)
          try {
            await ctx.session.synthetic({ sessionID, text })
          } catch (error) {
            log(`synthetic queue status failed: ${error instanceof Error ? error.message : String(error)}`)
          }
        },
      })
      editor.add({
        name: "task-add",
        description: "quota-watchdog: add a task to the queue (text after the command)",
        execute: async (input: { sessionID: string; prompt?: { text?: string } }) => {
          const text = extractCommandText(input.prompt?.text, "task-add")
          if (!text) {
            try {
              await ctx.session.synthetic({
                sessionID: input.sessionID,
                text: "用法：/task-add <任务提示词>（会在额度允许时自动执行到当前会话）",
              })
            } catch {}
            return
          }
          try {
            await queue.add(text, input.sessionID)
            try {
              await ctx.session.synthetic({
                sessionID: input.sessionID,
                text: `已加入任务队列（${queue.snapshot().pending} 个待执行）：${text.slice(0, 60)}`,
              })
            } catch {}
          } catch (error) {
            log(`task-add failed: ${error instanceof Error ? error.message : String(error)}`)
          }
        },
      })
    })

    return () => {
      retired = true
      if (pollTimer) clearInterval(pollTimer)
      if (wakeTimer) clearInterval(wakeTimer)
      queue.dispose()
      for (const registration of hookRegistrations) void registration.dispose()
      if (rpcRegistration) void rpcRegistration.dispose()
      // Hand the lease back: a deliberate teardown (hot reload) must not leave
      // the next instance dormant until the heartbeat expires.
      if (isOwner) {
        void (async () => {
          try {
            const current = (await ctx.storage.get(STORAGE_KEY)) as WatchdogState | undefined
            if (current?.owner === instanceID) {
              current.owner = undefined
              current.ownerBeatAt = undefined
              await ctx.storage.set(STORAGE_KEY, JSON.parse(JSON.stringify(current)))
            }
          } catch {
            // The heartbeat expires on its own anyway.
          }
        })()
      }
    }
  },
})
