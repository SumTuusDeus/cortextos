import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir, homedir } from 'os';
import {
  buildStatusReport,
  countInbox,
  countRestartsToday,
  countTasks,
  getModelContextLimit,
  readContextUsage,
  readHeartbeat,
} from '../../../src/daemon/status-report.js';

describe('status-report.getModelContextLimit', () => {
  it('returns 1M for [1m]-suffixed model strings', () => {
    expect(getModelContextLimit('claude-opus-4-7[1m]')).toBe(1_000_000);
    expect(getModelContextLimit('claude-sonnet-4-6[1m]')).toBe(1_000_000);
    expect(getModelContextLimit('whatever[1M]')).toBe(1_000_000);
  });

  it('returns 200K for unsuffixed models and unknown values', () => {
    expect(getModelContextLimit('claude-opus-4-7')).toBe(200_000);
    expect(getModelContextLimit('claude-haiku-4-5')).toBe(200_000);
    expect(getModelContextLimit(undefined)).toBe(200_000);
    expect(getModelContextLimit('')).toBe(200_000);
  });
});

describe('status-report.countRestartsToday', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cortextos-statrep-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('returns 0 when restarts.log is missing', () => {
    expect(countRestartsToday(dir)).toBe(0);
  });

  it('counts entries timestamped today and ignores other days', () => {
    const today = new Date().toISOString().slice(0, 10);
    const lines = [
      `[${today}T00:01:00Z] HARD-RESTART: a`,
      `[2020-01-01T00:00:00Z] HARD-RESTART: ancient`,
      `[${today}T01:02:03Z] HARD-RESTART: b`,
      '',
    ].join('\n');
    writeFileSync(join(dir, 'restarts.log'), lines);
    expect(countRestartsToday(dir)).toBe(2);
  });
});

describe('status-report.countInbox', () => {
  let ctxRoot: string;

  beforeEach(() => {
    ctxRoot = mkdtempSync(join(tmpdir(), 'cortextos-statrep-inbox-'));
  });

  afterEach(() => {
    rmSync(ctxRoot, { recursive: true, force: true });
  });

  it('returns 0 when the inbox dir does not exist', () => {
    expect(countInbox(ctxRoot, 'alice')).toBe(0);
  });

  it('counts only .json files in the agent inbox', () => {
    const inbox = join(ctxRoot, 'inbox', 'alice');
    mkdirSync(inbox, { recursive: true });
    writeFileSync(join(inbox, 'msg_1.json'), '{}');
    writeFileSync(join(inbox, 'msg_2.json'), '{}');
    writeFileSync(join(inbox, 'README.txt'), 'noise');
    expect(countInbox(ctxRoot, 'alice')).toBe(2);
  });
});

describe('status-report.countTasks', () => {
  let ctxRoot: string;

  beforeEach(() => {
    ctxRoot = mkdtempSync(join(tmpdir(), 'cortextos-statrep-tasks-'));
  });

  afterEach(() => {
    rmSync(ctxRoot, { recursive: true, force: true });
  });

  it('returns zeroes when org is undefined', () => {
    expect(countTasks(ctxRoot, undefined, 'alice')).toEqual({ pending: 0, inProgress: 0 });
  });

  it('counts only this agent\'s non-archived pending and in_progress tasks', () => {
    const taskDir = join(ctxRoot, 'orgs', 'acme', 'tasks');
    mkdirSync(taskDir, { recursive: true });
    const writeTask = (id: string, body: object) => {
      writeFileSync(join(taskDir, `task_${id}.json`), JSON.stringify(body));
    };
    writeTask('1', { assigned_to: 'alice', status: 'pending' });
    writeTask('2', { assigned_to: 'alice', status: 'in_progress' });
    writeTask('3', { assigned_to: 'alice', status: 'in_progress' });
    writeTask('4', { assigned_to: 'alice', status: 'completed' });
    writeTask('5', { assigned_to: 'bob', status: 'pending' });
    writeTask('6', { assigned_to: 'alice', status: 'pending', archived: true });
    writeFileSync(join(taskDir, 'task_garbage.json'), 'not json');

    expect(countTasks(ctxRoot, 'acme', 'alice')).toEqual({ pending: 1, inProgress: 2 });
  });
});

describe('status-report.readHeartbeat', () => {
  let ctxRoot: string;

  beforeEach(() => {
    ctxRoot = mkdtempSync(join(tmpdir(), 'cortextos-statrep-hb-'));
  });

  afterEach(() => {
    rmSync(ctxRoot, { recursive: true, force: true });
  });

  it('returns null when heartbeat.json is missing', () => {
    expect(readHeartbeat(ctxRoot, 'alice')).toBeNull();
  });

  it('parses status_text and timestamp into ageSeconds', () => {
    const stateDir = join(ctxRoot, 'state', 'alice');
    mkdirSync(stateDir, { recursive: true });
    const ts = new Date(Date.now() - 5_000).toISOString();
    writeFileSync(
      join(stateDir, 'heartbeat.json'),
      JSON.stringify({ timestamp: ts, status_text: 'working on X' }),
    );
    const hb = readHeartbeat(ctxRoot, 'alice');
    expect(hb).not.toBeNull();
    expect(hb!.text).toBe('working on X');
    expect(hb!.timestamp).toBe(ts);
    expect(hb!.ageSeconds).toBeGreaterThanOrEqual(4);
    expect(hb!.ageSeconds).toBeLessThan(60);
  });
});

describe('status-report.readContextUsage', () => {
  // The function reads from ~/.claude/projects/<encoded-cwd>/, so we synthesise
  // a fake encoded directory using a unique tmp path and clean it up after.
  let agentDir: string;
  let projectDir: string;

  beforeEach(() => {
    agentDir = mkdtempSync(join(tmpdir(), 'cortextos-statrep-ctx-'));
    const encoded = agentDir.replace(/\//g, '-');
    projectDir = join(homedir(), '.claude', 'projects', encoded);
    mkdirSync(projectDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(projectDir, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  });

  it('returns null when no jsonl exists', () => {
    expect(readContextUsage(agentDir, 'claude-opus-4-7[1m]')).toBeNull();
  });

  it('sums input + cache_read + cache_creation from the latest assistant turn', () => {
    const lines = [
      JSON.stringify({ type: 'user', message: { content: 'hi' } }),
      JSON.stringify({
        type: 'assistant',
        message: {
          usage: {
            input_tokens: 100,
            cache_read_input_tokens: 50_000,
            cache_creation_input_tokens: 1_000,
            output_tokens: 250,
          },
        },
      }),
      JSON.stringify({
        type: 'assistant',
        message: {
          usage: {
            input_tokens: 1,
            cache_read_input_tokens: 96_000,
            cache_creation_input_tokens: 500,
            output_tokens: 280,
          },
        },
      }),
    ].join('\n');
    writeFileSync(join(projectDir, 'session-abc.jsonl'), lines);

    const ctx = readContextUsage(agentDir, 'claude-opus-4-7[1m]');
    expect(ctx).not.toBeNull();
    expect(ctx!.used).toBe(96_501);
    expect(ctx!.limit).toBe(1_000_000);
    expect(ctx!.percent).toBeCloseTo(9.6501, 3);
  });
});

describe('status-report.buildStatusReport', () => {
  let ctxRoot: string;
  let agentDir: string;

  beforeEach(() => {
    ctxRoot = mkdtempSync(join(tmpdir(), 'cortextos-statrep-build-'));
    agentDir = mkdtempSync(join(tmpdir(), 'cortextos-statrep-build-agent-'));
  });

  afterEach(() => {
    rmSync(ctxRoot, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  });

  it('produces a multi-line plaintext report with the core fields', () => {
    const report = buildStatusReport({
      name: 'alice',
      agentDir,
      model: 'claude-opus-4-7[1m]',
      effort: 'max',
      status: 'running',
      pid: 4242,
      uptimeSeconds: 3725,
      ctxRoot,
      org: 'acme',
    });
    expect(report).toMatch(/^Status: alice$/m);
    expect(report).toMatch(/^State: running$/m);
    expect(report).toMatch(/^Model: claude-opus-4-7\[1m\]$/m);
    expect(report).toMatch(/^Effort: max$/m);
    expect(report).toMatch(/^PID: 4242$/m);
    expect(report).toMatch(/^Uptime: 1h 2m$/m);
    expect(report).toMatch(/^Inbox: 0 un-ACKd$/m);
    expect(report).toMatch(/^Tasks: 0 pending, 0 in-progress$/m);
    expect(report).toMatch(/^Restarts today: 0$/m);
    // Context falls back to "unavailable" when no jsonl exists for the test agentDir.
    expect(report).toMatch(/^Context: unavailable$/m);
    expect(report).toMatch(/^Heartbeat: never$/m);
  });
});
