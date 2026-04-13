import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, existsSync, readFileSync, mkdirSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { logEvent } from '../../../src/bus/event';
import type { BusPaths } from '../../../src/types';

function makePaths(testDir: string, agent: string = 'test-agent'): BusPaths {
  return {
    ctxRoot: testDir,
    inbox: join(testDir, 'inbox', agent),
    inflight: join(testDir, 'inflight', agent),
    processed: join(testDir, 'processed', agent),
    logDir: join(testDir, 'logs', agent),
    stateDir: join(testDir, 'state', agent),
    taskDir: join(testDir, 'tasks'),
    approvalDir: join(testDir, 'approvals'),
    analyticsDir: join(testDir, 'analytics'),
    heartbeatDir: join(testDir, 'heartbeats'),
  };
}

describe('logEvent', () => {
  let testDir: string;

  beforeEach(() => {
    testDir = mkdtempSync(join(tmpdir(), 'cortextos-event-test-'));
  });

  afterEach(() => {
    rmSync(testDir, { recursive: true, force: true });
  });

  it('writes event to daily JSONL file', () => {
    const paths = makePaths(testDir);
    logEvent(paths, 'test-agent', 'test-org', 'action', 'test_event', 'info', { key: 'value' });

    const today = new Date().toISOString().split('T')[0];
    const eventsDir = join(paths.analyticsDir, 'events', 'test-agent');
    const eventFile = join(eventsDir, `${today}.jsonl`);
    expect(existsSync(eventFile)).toBe(true);

    const line = readFileSync(eventFile, 'utf-8').trim();
    const event = JSON.parse(line);
    expect(event.agent).toBe('test-agent');
    expect(event.event).toBe('test_event');
    expect(event.category).toBe('action');
    expect(event.severity).toBe('info');
    expect(event.metadata.key).toBe('value');
  });

  it('S15: refreshes heartbeat timestamp when heartbeat.json exists', () => {
    const paths = makePaths(testDir);

    // Create a stale heartbeat.json
    mkdirSync(paths.stateDir, { recursive: true });
    const staleHeartbeat = {
      agent: 'test-agent',
      org: 'test-org',
      status: 'working on something',
      last_heartbeat: '2026-01-01T00:00:00Z',
      mode: 'day',
    };
    writeFileSync(join(paths.stateDir, 'heartbeat.json'), JSON.stringify(staleHeartbeat));

    // Log an event
    logEvent(paths, 'test-agent', 'test-org', 'action', 'test_event', 'info');

    // Heartbeat timestamp should be refreshed
    const hb = JSON.parse(readFileSync(join(paths.stateDir, 'heartbeat.json'), 'utf-8'));
    expect(hb.last_heartbeat).not.toBe('2026-01-01T00:00:00Z');
    // Status text should be preserved
    expect(hb.status).toBe('working on something');
    expect(hb.agent).toBe('test-agent');
  });

  it('S15: does not fail when heartbeat.json does not exist', () => {
    const paths = makePaths(testDir);

    // No heartbeat.json — logEvent should still work without error
    expect(() => {
      logEvent(paths, 'test-agent', 'test-org', 'action', 'test_event', 'info');
    }).not.toThrow();

    // Event should still be written
    const today = new Date().toISOString().split('T')[0];
    const eventFile = join(paths.analyticsDir, 'events', 'test-agent', `${today}.jsonl`);
    expect(existsSync(eventFile)).toBe(true);
  });
});
