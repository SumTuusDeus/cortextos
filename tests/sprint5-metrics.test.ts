import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, readFileSync, writeFileSync, mkdirSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import {
  collectMetrics,
  parseUsageOutput,
  storeUsageData,
  collectTelegramCommands,
  shortenForTelegram,
} from '../src/bus/metrics.js';

describe('Sprint 5: Observability & Metrics', () => {
  const testDir = join(tmpdir(), `cortextos-sprint5-${Date.now()}`);
  const ctxRoot = join(testDir, 'ctx');

  beforeEach(() => {
    mkdirSync(join(ctxRoot, 'config'), { recursive: true });
    mkdirSync(join(ctxRoot, 'state'), { recursive: true });
    mkdirSync(join(ctxRoot, 'tasks'), { recursive: true });
    mkdirSync(join(ctxRoot, 'approvals', 'pending'), { recursive: true });
    mkdirSync(join(ctxRoot, 'analytics', 'events'), { recursive: true });
  });

  afterEach(() => {
    try { rmSync(testDir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  describe('collectMetrics', () => {
    it('returns empty report with no agents', () => {
      writeFileSync(join(ctxRoot, 'config', 'enabled-agents.json'), '{}', 'utf-8');
      // S5: collectMetrics now merges enabled-agents.json with listAgents.
      // Isolate from real agents by pointing CTX_FRAMEWORK_ROOT to the test dir.
      const origRoot = process.env.CTX_FRAMEWORK_ROOT;
      process.env.CTX_FRAMEWORK_ROOT = testDir;
      try {
        const report = collectMetrics(ctxRoot);
        expect(report.timestamp).toBeTruthy();
        expect(report.system.agents_total).toBe(0);
        expect(report.system.agents_healthy).toBe(0);
        expect(report.system.total_tasks_completed).toBe(0);
        expect(report.system.approvals_pending).toBe(0);
      } finally {
        process.env.CTX_FRAMEWORK_ROOT = origRoot;
      }
    });

    it('counts tasks per agent by status', () => {
      writeFileSync(join(ctxRoot, 'config', 'enabled-agents.json'), JSON.stringify({ bot1: { enabled: true } }), 'utf-8');
      mkdirSync(join(ctxRoot, 'state', 'bot1'), { recursive: true });

      // Create tasks
      writeFileSync(join(ctxRoot, 'tasks', 'task1.json'), JSON.stringify({ assigned_to: 'bot1', status: 'completed' }), 'utf-8');
      writeFileSync(join(ctxRoot, 'tasks', 'task2.json'), JSON.stringify({ assigned_to: 'bot1', status: 'pending' }), 'utf-8');
      writeFileSync(join(ctxRoot, 'tasks', 'task3.json'), JSON.stringify({ assigned_to: 'bot1', status: 'in_progress' }), 'utf-8');
      writeFileSync(join(ctxRoot, 'tasks', 'task4.json'), JSON.stringify({ assigned_to: 'other', status: 'completed' }), 'utf-8');

      const report = collectMetrics(ctxRoot);
      expect(report.agents.bot1.tasks_completed).toBe(1);
      expect(report.agents.bot1.tasks_pending).toBe(1);
      expect(report.agents.bot1.tasks_in_progress).toBe(1);
      expect(report.system.total_tasks_completed).toBe(1);
    });

    it('detects healthy heartbeats', () => {
      writeFileSync(join(ctxRoot, 'config', 'enabled-agents.json'), JSON.stringify({ bot1: { enabled: true } }), 'utf-8');
      const stateDir = join(ctxRoot, 'state', 'bot1');
      mkdirSync(stateDir, { recursive: true });

      // Fresh heartbeat
      writeFileSync(join(stateDir, 'heartbeat.json'), JSON.stringify({
        last_heartbeat: new Date().toISOString(),
      }), 'utf-8');

      const report = collectMetrics(ctxRoot);
      expect(report.agents.bot1.heartbeat_stale).toBe(false);
      expect(report.system.agents_healthy).toBe(1);
    });

    it('detects stale heartbeats', () => {
      writeFileSync(join(ctxRoot, 'config', 'enabled-agents.json'), JSON.stringify({ bot1: { enabled: true } }), 'utf-8');
      const stateDir = join(ctxRoot, 'state', 'bot1');
      mkdirSync(stateDir, { recursive: true });

      // Old heartbeat (6 hours ago)
      const oldTime = new Date(Date.now() - 6 * 60 * 60 * 1000).toISOString();
      writeFileSync(join(stateDir, 'heartbeat.json'), JSON.stringify({
        last_heartbeat: oldTime,
      }), 'utf-8');

      const report = collectMetrics(ctxRoot);
      expect(report.agents.bot1.heartbeat_stale).toBe(true);
      expect(report.system.agents_healthy).toBe(0);
    });

    it('counts pending approvals', () => {
      writeFileSync(join(ctxRoot, 'config', 'enabled-agents.json'), '{}', 'utf-8');
      writeFileSync(join(ctxRoot, 'approvals', 'pending', 'ap1.json'), '{}', 'utf-8');
      writeFileSync(join(ctxRoot, 'approvals', 'pending', 'ap2.json'), '{}', 'utf-8');

      const report = collectMetrics(ctxRoot);
      expect(report.system.approvals_pending).toBe(2);
    });

    it('writes report to analytics/reports/latest.json', () => {
      writeFileSync(join(ctxRoot, 'config', 'enabled-agents.json'), '{}', 'utf-8');
      collectMetrics(ctxRoot);
      const reportPath = join(ctxRoot, 'analytics', 'reports', 'latest.json');
      expect(existsSync(reportPath)).toBe(true);
      const report = JSON.parse(readFileSync(reportPath, 'utf-8'));
      expect(report.timestamp).toBeTruthy();
      expect(report.system).toBeDefined();
    });

    it('writes to org-scoped and system-wide reports when org specified', () => {
      writeFileSync(join(ctxRoot, 'config', 'enabled-agents.json'), '{}', 'utf-8');
      mkdirSync(join(ctxRoot, 'orgs', 'testorg', 'analytics'), { recursive: true });
      collectMetrics(ctxRoot, 'testorg');

      expect(existsSync(join(ctxRoot, 'orgs', 'testorg', 'analytics', 'reports', 'latest.json'))).toBe(true);
      expect(existsSync(join(ctxRoot, 'analytics', 'reports', 'latest.json'))).toBe(true);
    });

    it('counts errors from event logs', () => {
      writeFileSync(join(ctxRoot, 'config', 'enabled-agents.json'), JSON.stringify({ bot1: { enabled: true } }), 'utf-8');
      mkdirSync(join(ctxRoot, 'state', 'bot1'), { recursive: true });

      const today = new Date().toISOString().split('T')[0];
      const eventDir = join(ctxRoot, 'analytics', 'events', 'bot1');
      mkdirSync(eventDir, { recursive: true });
      writeFileSync(join(eventDir, `${today}.jsonl`), [
        '{"category":"error","event":"crash"}',
        '{"category":"info","event":"heartbeat"}',
        '{"category":"error","event":"timeout"}',
      ].join('\n'), 'utf-8');

      const report = collectMetrics(ctxRoot);
      expect(report.agents.bot1.errors_today).toBe(2);
    });
  });

  describe('parseUsageOutput', () => {
    it('parses session percentage', () => {
      const output = 'Current session\n  42%\n  Resets in 3h';
      const result = parseUsageOutput(output, 'testbot');
      expect(result.session.used_pct).toBe(42);
      expect(result.agent).toBe('testbot');
    });

    it('defaults to 0 when no match', () => {
      const result = parseUsageOutput('no usage data', 'testbot');
      expect(result.session.used_pct).toBe(0);
      expect(result.week_all_models.used_pct).toBe(0);
      expect(result.week_sonnet.used_pct).toBe(0);
    });

    it('includes timestamp', () => {
      const result = parseUsageOutput('', 'testbot');
      expect(result.timestamp).toBeTruthy();
      expect(new Date(result.timestamp).getTime()).toBeGreaterThan(0);
    });
  });

  describe('storeUsageData', () => {
    it('writes latest.json', () => {
      const data = {
        agent: 'testbot',
        timestamp: new Date().toISOString(),
        session: { used_pct: 50, resets: '3h' },
        week_all_models: { used_pct: 30, resets: '4d' },
        week_sonnet: { used_pct: 20 },
      };
      storeUsageData(ctxRoot, data);

      const latestPath = join(ctxRoot, 'state', 'usage', 'latest.json');
      expect(existsSync(latestPath)).toBe(true);
      const stored = JSON.parse(readFileSync(latestPath, 'utf-8'));
      expect(stored.agent).toBe('testbot');
      expect(stored.session.used_pct).toBe(50);
    });

    it('appends to daily JSONL', () => {
      const today = new Date().toISOString().split('T')[0];
      const data = {
        agent: 'testbot',
        timestamp: new Date().toISOString(),
        session: { used_pct: 50, resets: '' },
        week_all_models: { used_pct: 30, resets: '' },
        week_sonnet: { used_pct: 20 },
      };
      storeUsageData(ctxRoot, data);
      storeUsageData(ctxRoot, data); // second write

      const dailyPath = join(ctxRoot, 'state', 'usage', `${today}.jsonl`);
      expect(existsSync(dailyPath)).toBe(true);
      const lines = readFileSync(dailyPath, 'utf-8').trim().split('\n');
      expect(lines.length).toBe(2);
    });
  });

  describe('collectTelegramCommands', () => {
    // System commands are always prepended — filter them out in skill-collection
    // assertions to keep tests focused on the scanner's behavior. The dedicated
    // "SYSTEM_COMMANDS" describe block below covers the prepend behavior itself.
    const skillsOnly = (cmds: { command: string; description: string }[]) =>
      cmds.filter(c => c.command !== 'new' && c.command !== 'status' && c.command !== 'ping');

    it('collects commands from skills directory', () => {
      const scanDir = join(testDir, 'agent');
      const skillDir = join(scanDir, 'skills', 'autoresearch');
      mkdirSync(skillDir, { recursive: true });
      writeFileSync(join(skillDir, 'SKILL.md'), [
        '---',
        'name: autoresearch',
        'description: Automated web research',
        '---',
        'Content',
      ].join('\n'), 'utf-8');

      const commands = skillsOnly(collectTelegramCommands([scanDir]));
      expect(commands.length).toBe(1);
      expect(commands[0].command).toBe('autoresearch');
      expect(commands[0].description).toBe('Automated web research');
    });

    it('sanitizes command names', () => {
      const scanDir = join(testDir, 'agent2');
      const skillDir = join(scanDir, 'skills', 'cron-management');
      mkdirSync(skillDir, { recursive: true });
      writeFileSync(join(skillDir, 'SKILL.md'), '---\nname: cron-management\ndescription: Manage crons\n---\n', 'utf-8');

      const commands = skillsOnly(collectTelegramCommands([scanDir]));
      expect(commands[0].command).toBe('cron_management');
    });

    it('skips non-invocable skills', () => {
      const scanDir = join(testDir, 'agent3');
      const skillDir = join(scanDir, 'skills', 'internal');
      mkdirSync(skillDir, { recursive: true });
      writeFileSync(join(skillDir, 'SKILL.md'), '---\nname: internal\ndescription: Internal only\nuser-invocable: false\n---\n', 'utf-8');

      const commands = skillsOnly(collectTelegramCommands([scanDir]));
      expect(commands.length).toBe(0);
    });

    it('deduplicates commands across directories', () => {
      const dir1 = join(testDir, 'dir1');
      const dir2 = join(testDir, 'dir2');
      mkdirSync(join(dir1, 'skills', 'test-skill'), { recursive: true });
      mkdirSync(join(dir2, 'skills', 'test-skill'), { recursive: true });
      writeFileSync(join(dir1, 'skills', 'test-skill', 'SKILL.md'), '---\nname: test-skill\ndescription: First\n---\n', 'utf-8');
      writeFileSync(join(dir2, 'skills', 'test-skill', 'SKILL.md'), '---\nname: test-skill\ndescription: Second\n---\n', 'utf-8');

      const commands = skillsOnly(collectTelegramCommands([dir1, dir2]));
      expect(commands.length).toBe(1);
      expect(commands[0].description).toBe('First'); // first wins
    });

    it('collects from .claude/commands/', () => {
      const scanDir = join(testDir, 'agent4');
      const cmdDir = join(scanDir, '.claude', 'commands');
      mkdirSync(cmdDir, { recursive: true });
      writeFileSync(join(cmdDir, 'deploy.md'), '---\nname: deploy\ndescription: Deploy the app\n---\n', 'utf-8');

      const commands = skillsOnly(collectTelegramCommands([scanDir]));
      expect(commands.length).toBe(1);
      expect(commands[0].command).toBe('deploy');
    });

    it('handles missing directories gracefully — system commands still register', () => {
      // No skills found, but daemon-intercepts should still appear so they
      // populate Telegram autocomplete on a fresh agent with no skill files.
      const commands = collectTelegramCommands(['/nonexistent']);
      expect(skillsOnly(commands).length).toBe(0);
      expect(commands.find(c => c.command === 'new')).toBeDefined();
      expect(commands.find(c => c.command === 'status')).toBeDefined();
    });

    it('truncates skill descriptions for Telegram', () => {
      const scanDir = join(testDir, 'agent5');
      const skillDir = join(scanDir, 'skills', 'verbose');
      mkdirSync(skillDir, { recursive: true });
      const longDesc = 'A'.repeat(300);
      writeFileSync(join(skillDir, 'SKILL.md'), `---\nname: verbose\ndescription: ${longDesc}\n---\n`, 'utf-8');

      const commands = skillsOnly(collectTelegramCommands([scanDir]));
      // Telegram cap is 80 chars to keep aggregate payload under setMyCommands' undocumented limit.
      expect(commands[0].description.length).toBeLessThanOrEqual(80);
    });

    it('keeps total payload well under Telegram setMyCommands aggregate limit (~4KB)', () => {
      // Simulate a realistic deployment: 30 skills with the kind of long agent-instruction
      // descriptions cortextOS skills routinely have. Without the cap, this would blow Telegram's
      // payload cap and the entire registration would fail.
      const scanDir = join(testDir, 'agent-payload');
      for (let i = 0; i < 30; i++) {
        const skillDir = join(scanDir, 'skills', `skill_${i}`);
        mkdirSync(skillDir, { recursive: true });
        writeFileSync(
          join(skillDir, 'SKILL.md'),
          `---\nname: skill_${i}\ndescription: ${'You are about to do something that needs a long instruction here. '.repeat(8)}\n---\n`,
          'utf-8',
        );
      }
      const commands = collectTelegramCommands([scanDir]);
      const totalBytes = commands.reduce((s, c) => s + c.command.length + c.description.length, 0);
      expect(totalBytes).toBeLessThan(4000);
    });

    describe('SYSTEM_COMMANDS prepend behavior', () => {
      it('prepends /new, /status, /ping to the registered list', () => {
        const commands = collectTelegramCommands([]);
        const names = commands.map(c => c.command);
        expect(names).toContain('new');
        expect(names).toContain('status');
        expect(names).toContain('ping');
        // System commands come first so they appear at the top of Telegram's menu
        expect(commands[0].command).toBe('new');
        expect(commands[1].command).toBe('status');
        expect(commands[2].command).toBe('ping');
      });

      it('does not duplicate when a skill happens to share a system command name', () => {
        const scanDir = join(testDir, 'agent6');
        const skillDir = join(scanDir, 'skills', 'status');
        mkdirSync(skillDir, { recursive: true });
        writeFileSync(join(skillDir, 'SKILL.md'), '---\nname: status\ndescription: Conflicting skill\n---\n', 'utf-8');

        const commands = collectTelegramCommands([scanDir]);
        const statusEntries = commands.filter(c => c.command === 'status');
        expect(statusEntries.length).toBe(1);
        // System description wins (it was added first, the deduper drops the skill copy)
        expect(statusEntries[0].description).not.toBe('Conflicting skill');
      });
    });

    describe('shortenForTelegram', () => {
      it('returns short input unchanged', () => {
        expect(shortenForTelegram('Short label')).toBe('Short label');
      });

      it('collapses internal whitespace', () => {
        expect(shortenForTelegram('hello   world\n\tagain')).toBe('hello world again');
      });

      it('truncates on a word boundary when over the cap', () => {
        const long =
          'You just completed a complex task that required eight or more distinct tool calls and you should now do something';
        const out = shortenForTelegram(long);
        expect(out.length).toBeLessThanOrEqual(80);
        expect(long.startsWith(out)).toBe(true);
        // The next char in the source must be whitespace — proves we cut on a word boundary
        // rather than mid-word.
        expect(long[out.length]).toBe(' ');
      });

      it('falls back to a hard cut if no late-enough word boundary exists', () => {
        const noSpaces = 'A'.repeat(120);
        expect(shortenForTelegram(noSpaces).length).toBe(80);
      });

      it('strips trailing punctuation introduced by the cut', () => {
        const punct = 'word — word — word — word — word — word — word — word — word — word';
        const out = shortenForTelegram(punct);
        expect(out).not.toMatch(/[\s,;:.\u2014-]$/);
      });

      it('respects an explicit max', () => {
        expect(shortenForTelegram('hello world this is longer', 10)).toBe('hello');
      });
    });
  });
});
