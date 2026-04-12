/**
 * E1 experiment: Telegram Markdown v1 sanitizer tests.
 *
 * Covers all 4 failure classes from the proposal:
 *   Class 1: sanitizer should eliminate parse errors (identifier underscores, unbalanced markers)
 *   Class 2: sanitizer must not introduce new failures (no content loss, no semantic change)
 *   Class 3: sanitizer must not break previously-fine messages (plain text passthrough)
 *   Class 4: sanitizer must actually modify known-bad patterns (not a no-op)
 *
 * See projects/sentinel/E1-telegram-sanitizer-proposal.md for the full experiment spec.
 */
import { describe, it, expect } from 'vitest';
import { sanitizeTelegramMarkdown } from '../../../src/telegram/sanitize';

describe('sanitizeTelegramMarkdown — context-aware mode', () => {
  // --- Failure Class 3: plain text passthrough (must not break good messages) ---

  it('passes through plain text with no special chars unchanged', () => {
    const input = 'Hello world, this is a normal message.';
    const result = sanitizeTelegramMarkdown(input);
    expect(result.text).toBe(input);
    expect(result.charsEscaped).toBe(0);
  });

  it('passes through empty string', () => {
    const result = sanitizeTelegramMarkdown('');
    expect(result.text).toBe('');
    expect(result.charsEscaped).toBe(0);
  });

  it('preserves intentional bold (*text*)', () => {
    const input = 'This is *bold text* in a message.';
    const result = sanitizeTelegramMarkdown(input);
    expect(result.text).toBe(input);
    expect(result.charsEscaped).toBe(0);
  });

  it('preserves intentional italic (_text_)', () => {
    const input = 'This is _italic text_ in a message.';
    const result = sanitizeTelegramMarkdown(input);
    expect(result.text).toBe(input);
    expect(result.charsEscaped).toBe(0);
  });

  it('preserves intentional inline code (`code`)', () => {
    const input = 'Run `npm install` to set up.';
    const result = sanitizeTelegramMarkdown(input);
    expect(result.text).toBe(input);
    expect(result.charsEscaped).toBe(0);
  });

  it('preserves intentional code blocks', () => {
    const input = 'Here is code:\n```\nconst x = snake_case_var;\n```\nDone.';
    const result = sanitizeTelegramMarkdown(input);
    expect(result.text).toBe(input);
    expect(result.charsEscaped).toBe(0);
  });

  it('preserves well-formed links [text](url)', () => {
    const input = 'Visit [our site](http://example.com) for details.';
    const result = sanitizeTelegramMarkdown(input);
    expect(result.text).toBe(input);
    expect(result.charsEscaped).toBe(0);
  });

  // --- Failure Class 4: must actually modify known-bad patterns ---

  it('escapes underscores in snake_case identifiers', () => {
    const input = 'Check enabled_agents.json for the config.';
    const result = sanitizeTelegramMarkdown(input);
    expect(result.text).toBe('Check enabled\\_agents.json for the config.');
    expect(result.charsEscaped).toBeGreaterThan(0);
    expect(result.escapedPatterns.length).toBeGreaterThan(0);
  });

  it('escapes multiple underscores in a compound identifier', () => {
    const input = 'Run task_1775797050447_843 now.';
    const result = sanitizeTelegramMarkdown(input);
    expect(result.text).toBe('Run task\\_1775797050447\\_843 now.');
    expect(result.charsEscaped).toBe(2);
  });

  it('escapes underscores in deeply nested identifiers', () => {
    const input = 'The file is snake_case_variable_name here.';
    const result = sanitizeTelegramMarkdown(input);
    expect(result.text).toBe('The file is snake\\_case\\_variable\\_name here.');
    expect(result.charsEscaped).toBe(3);
  });

  // --- Failure Class 1: eliminate parse errors (unbalanced markers) ---

  it('fixes unbalanced asterisk', () => {
    const input = 'Calculate 2*3 for the result.';
    const result = sanitizeTelegramMarkdown(input);
    // The * is between digits — not an identifier underscore issue,
    // but the unbalanced-marker check should catch the lone *
    expect(result.text).toContain('\\*');
    expect(result.charsEscaped).toBeGreaterThan(0);
  });

  it('fixes unbalanced underscore at word start without matching close', () => {
    const input = 'The _private variable broke things';
    const result = sanitizeTelegramMarkdown(input);
    expect(result.text).toContain('\\_');
    expect(result.charsEscaped).toBeGreaterThan(0);
  });

  it('escapes orphan [ without matching ](url)', () => {
    const input = 'Array items [0] and [1] are first.';
    const result = sanitizeTelegramMarkdown(input);
    expect(result.text).toContain('\\[');
    expect(result.charsEscaped).toBeGreaterThan(0);
  });

  // --- Failure Class 2: must not introduce new failures ---

  it('does not double-escape already-escaped underscores', () => {
    const input = 'Already escaped: enabled\\_agents works.';
    const result = sanitizeTelegramMarkdown(input);
    expect(result.text).toBe(input);
    expect(result.charsEscaped).toBe(0);
  });

  it('does not touch underscores inside code blocks', () => {
    const input = '```\nconst my_var = snake_case;\n```';
    const result = sanitizeTelegramMarkdown(input);
    expect(result.text).toBe(input);
    expect(result.charsEscaped).toBe(0);
  });

  it('does not touch underscores inside inline code', () => {
    const input = 'Run `my_function()` to test.';
    const result = sanitizeTelegramMarkdown(input);
    expect(result.text).toBe(input);
    expect(result.charsEscaped).toBe(0);
  });

  it('preserves message content length (escaping adds backslashes, never removes chars)', () => {
    const input = 'File: config_file_name.json and task_123';
    const result = sanitizeTelegramMarkdown(input);
    // Original content must be recoverable — no chars removed
    expect(result.text.replace(/\\/g, '')).toBe(input);
  });

  // --- Mixed content (realistic agent messages) ---

  it('handles a realistic agent status message', () => {
    const input = 'Fleet: 4/4 healthy. Check enabled_agents.json — task_123 completed. Run `cortextos status` for details.';
    const result = sanitizeTelegramMarkdown(input);
    // Identifiers escaped, inline code preserved, plain text untouched
    expect(result.text).toContain('enabled\\_agents');
    expect(result.text).toContain('task\\_123');
    expect(result.text).toContain('`cortextos status`');
    expect(result.charsEscaped).toBeGreaterThan(0);
  });

  it('handles bold + identifier underscore in same message', () => {
    const input = '*Important:* check collect_metrics output.';
    const result = sanitizeTelegramMarkdown(input);
    expect(result.text).toContain('*Important:*');
    expect(result.text).toContain('collect\\_metrics');
  });

  it('handles link with underscores in surrounding text', () => {
    const input = 'See [the docs](http://example.com/path) for my_config details.';
    const result = sanitizeTelegramMarkdown(input);
    expect(result.text).toContain('[the docs](http://example.com/path)');
    expect(result.text).toContain('my\\_config');
  });

  it('handles multi-line message with mixed content', () => {
    const input = [
      'System update:',
      '',
      '- enabled_agents.json fixed',
      '- task_1234 *completed*',
      '- Run `cortextos bus collect_metrics`',
      '',
      'See [dashboard](http://192.168.0.61:3000)',
    ].join('\n');
    const result = sanitizeTelegramMarkdown(input);
    expect(result.text).toContain('enabled\\_agents');
    expect(result.text).toContain('task\\_1234');
    expect(result.text).toContain('*completed*');
    expect(result.text).toContain('`cortextos bus collect_metrics`');
    expect(result.text).toContain('[dashboard](http://192.168.0.61:3000)');
  });
});

describe('sanitizeTelegramMarkdown — aggressive mode', () => {
  it('escapes all special chars outside code blocks', () => {
    const input = 'Check _italic_ and *bold* and [link].';
    const result = sanitizeTelegramMarkdown(input, { aggressive: true });
    expect(result.text).toContain('\\_');
    expect(result.text).toContain('\\*');
    expect(result.text).toContain('\\[');
    expect(result.charsEscaped).toBeGreaterThan(0);
  });

  it('preserves code blocks even in aggressive mode', () => {
    const input = 'Text with _underscores_ and ```\ncode_block\n```';
    const result = sanitizeTelegramMarkdown(input, { aggressive: true });
    expect(result.text).toContain('```\ncode_block\n```');
    // But underscores outside code are escaped
    expect(result.text).toMatch(/\\_/);
  });

  it('preserves inline code even in aggressive mode', () => {
    const input = 'Run `my_command` now with *emphasis*.';
    const result = sanitizeTelegramMarkdown(input, { aggressive: true });
    expect(result.text).toContain('`my_command`');
    expect(result.text).toContain('\\*');
  });
});

describe('sanitizeTelegramMarkdown — metadata', () => {
  it('returns accurate charsEscaped count', () => {
    const input = 'a_b_c_d';
    const result = sanitizeTelegramMarkdown(input);
    // 3 identifier underscores between a-b, b-c, c-d
    // After escaping: odd remaining unescaped underscores (0), so no unbalanced fix
    expect(result.charsEscaped).toBe(3);
  });

  it('returns escapedPatterns descriptions', () => {
    const input = 'Check enabled_agents.json now.';
    const result = sanitizeTelegramMarkdown(input);
    expect(result.escapedPatterns.length).toBeGreaterThan(0);
    expect(result.escapedPatterns[0]).toContain('identifier underscore');
  });
});
