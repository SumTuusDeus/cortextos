import { readdirSync, readFileSync, existsSync, statSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';

export interface StatusInputs {
  name: string;
  agentDir: string;
  model?: string;
  effort?: string;
  status?: string;
  pid?: number;
  uptimeSeconds?: number;
  ctxRoot: string;
  org?: string;
}

export interface ContextUsage {
  used: number;
  limit: number;
  percent: number;
}

const TOKENS_200K = 200_000;
const TOKENS_1M = 1_000_000;

/**
 * Resolve the model's context window limit from its config string.
 * The "[1m]" suffix opts in to the 1M-token tier; otherwise 200K.
 */
export function getModelContextLimit(model: string | undefined): number {
  if (!model) return TOKENS_200K;
  return /\[1m\]/i.test(model) ? TOKENS_1M : TOKENS_200K;
}

/**
 * Encode a working directory the way Claude Code does for its session storage:
 * absolute path with "/" replaced by "-".
 */
function encodeProjectDir(cwd: string): string {
  return cwd.replace(/\//g, '-');
}

/**
 * Find the most recently modified .jsonl in a Claude Code project directory.
 * Skips subagent transcripts (those live in subagents/).
 */
function findLatestSessionJsonl(projectDir: string): string | null {
  if (!existsSync(projectDir)) return null;
  let entries: string[];
  try {
    entries = readdirSync(projectDir);
  } catch {
    return null;
  }
  let latest: { path: string; mtime: number } | null = null;
  for (const entry of entries) {
    if (!entry.endsWith('.jsonl')) continue;
    const full = join(projectDir, entry);
    try {
      const s = statSync(full);
      if (!s.isFile()) continue;
      if (!latest || s.mtimeMs > latest.mtime) {
        latest = { path: full, mtime: s.mtimeMs };
      }
    } catch {
      // ignore unreadable entries
    }
  }
  return latest?.path ?? null;
}

/**
 * Walk a Claude Code session JSONL backwards and return the most recent
 * assistant turn's usage block. Returns null if none found or unreadable.
 *
 * Reads the file in one shot — sessions are small enough that streaming
 * is not yet needed and the simpler implementation is easier to reason about.
 */
function readLatestUsage(jsonlPath: string): { used: number } | null {
  let raw: string;
  try {
    raw = readFileSync(jsonlPath, 'utf-8');
  } catch {
    return null;
  }
  const lines = raw.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    let entry: any;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    const usage = entry?.message?.usage;
    if (!usage) continue;
    const inputTokens = Number(usage.input_tokens) || 0;
    const cacheRead = Number(usage.cache_read_input_tokens) || 0;
    const cacheCreate = Number(usage.cache_creation_input_tokens) || 0;
    return { used: inputTokens + cacheRead + cacheCreate };
  }
  return null;
}

/**
 * Read the latest context-window usage for an agent by inspecting the
 * Claude Code session JSONL written under ~/.claude/projects/.
 *
 * Returns null when the transcript can't be located (fresh session before
 * first turn, or non-standard CLAUDE_CONFIG_DIR setup).
 */
export function readContextUsage(agentDir: string, model: string | undefined): ContextUsage | null {
  const projectDir = join(homedir(), '.claude', 'projects', encodeProjectDir(agentDir));
  const jsonl = findLatestSessionJsonl(projectDir);
  if (!jsonl) return null;
  const u = readLatestUsage(jsonl);
  if (!u) return null;
  const limit = getModelContextLimit(model);
  const percent = limit > 0 ? (u.used / limit) * 100 : 0;
  return { used: u.used, limit, percent };
}

/**
 * Count entries in restarts.log for the current UTC day.
 */
export function countRestartsToday(logDir: string): number {
  const path = join(logDir, 'restarts.log');
  if (!existsSync(path)) return 0;
  let raw: string;
  try {
    raw = readFileSync(path, 'utf-8');
  } catch {
    return 0;
  }
  const today = new Date().toISOString().slice(0, 10);
  let n = 0;
  for (const line of raw.split('\n')) {
    if (line.startsWith(`[${today}`)) n++;
  }
  return n;
}

/**
 * Count un-ACK'd inbox files (.json) for an agent.
 */
export function countInbox(ctxRoot: string, agentName: string): number {
  const dir = join(ctxRoot, 'inbox', agentName);
  if (!existsSync(dir)) return 0;
  try {
    return readdirSync(dir).filter(f => f.endsWith('.json')).length;
  } catch {
    return 0;
  }
}

interface TaskCounts {
  pending: number;
  inProgress: number;
}

/**
 * Count this agent's pending and in_progress tasks from the org task dir.
 * Tasks are JSON files named task_*.json with assigned_to/status fields.
 */
export function countTasks(ctxRoot: string, org: string | undefined, agentName: string): TaskCounts {
  if (!org) return { pending: 0, inProgress: 0 };
  const taskDir = join(ctxRoot, 'orgs', org, 'tasks');
  if (!existsSync(taskDir)) return { pending: 0, inProgress: 0 };
  let files: string[];
  try {
    files = readdirSync(taskDir).filter(f => f.startsWith('task_') && f.endsWith('.json'));
  } catch {
    return { pending: 0, inProgress: 0 };
  }
  let pending = 0;
  let inProgress = 0;
  for (const file of files) {
    try {
      const t = JSON.parse(readFileSync(join(taskDir, file), 'utf-8'));
      if (t.archived) continue;
      if (t.assigned_to !== agentName) continue;
      if (t.status === 'pending') pending++;
      else if (t.status === 'in_progress') inProgress++;
    } catch {
      // skip corrupt
    }
  }
  return { pending, inProgress };
}

interface HeartbeatInfo {
  text: string;
  timestamp: string;
  ageSeconds: number;
}

/**
 * Read the latest heartbeat record. Returns null if missing/unreadable.
 */
export function readHeartbeat(ctxRoot: string, agentName: string): HeartbeatInfo | null {
  const path = join(ctxRoot, 'state', agentName, 'heartbeat.json');
  if (!existsSync(path)) return null;
  try {
    const data = JSON.parse(readFileSync(path, 'utf-8'));
    const ts: string = data.timestamp || data.last_seen || '';
    if (!ts) return null;
    const ageSeconds = Math.max(0, Math.floor((Date.now() - new Date(ts).getTime()) / 1000));
    return {
      text: String(data.status_text || data.status || ''),
      timestamp: ts,
      ageSeconds,
    };
  } catch {
    return null;
  }
}

function formatDuration(seconds: number | undefined): string {
  if (!seconds || seconds < 0) return 'unknown';
  if (seconds < 60) return `${seconds}s`;
  const m = Math.floor(seconds / 60);
  if (m < 60) return `${m}m ${seconds % 60}s`;
  const h = Math.floor(m / 60);
  const remM = m % 60;
  if (h < 24) return `${h}h ${remM}m`;
  const d = Math.floor(h / 24);
  return `${d}d ${h % 24}h`;
}

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}K`;
  return String(n);
}

/**
 * Build the multi-line /status report. Plain text, Telegram-safe (no
 * underscores or other Markdown specials in identifier values).
 */
export function buildStatusReport(inputs: StatusInputs): string {
  const lines: string[] = [];
  lines.push(`Status: ${inputs.name}`);
  lines.push(`State: ${inputs.status || 'unknown'}`);
  lines.push(`Model: ${inputs.model || 'unknown'}`);
  if (inputs.effort) lines.push(`Effort: ${inputs.effort}`);
  if (typeof inputs.pid === 'number') lines.push(`PID: ${inputs.pid}`);
  lines.push(`Uptime: ${formatDuration(inputs.uptimeSeconds)}`);

  const ctx = readContextUsage(inputs.agentDir, inputs.model);
  if (ctx) {
    lines.push(
      `Context: ${formatTokens(ctx.used)} / ${formatTokens(ctx.limit)} (${ctx.percent.toFixed(1)}%)`,
    );
  } else {
    lines.push('Context: unavailable');
  }

  const hb = readHeartbeat(inputs.ctxRoot, inputs.name);
  if (hb) {
    const age = formatDuration(hb.ageSeconds);
    lines.push(`Heartbeat: ${age} ago — ${hb.text || '(no text)'}`);
  } else {
    lines.push('Heartbeat: never');
  }

  lines.push(`Inbox: ${countInbox(inputs.ctxRoot, inputs.name)} un-ACKd`);

  const tasks = countTasks(inputs.ctxRoot, inputs.org, inputs.name);
  lines.push(`Tasks: ${tasks.pending} pending, ${tasks.inProgress} in-progress`);

  lines.push(`Restarts today: ${countRestartsToday(join(inputs.ctxRoot, 'logs', inputs.name))}`);

  return lines.join('\n');
}
