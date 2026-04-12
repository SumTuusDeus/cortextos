/**
 * Context-aware Telegram Markdown v1 sanitizer.
 *
 * Telegram's Markdown v1 parser fails silently or returns 400 Bad Request when
 * it encounters unbalanced special characters: _ * ` [
 *
 * The most common trigger in agent output is underscores inside identifiers
 * (snake_case, task_1234, enabled_agents.json). This sanitizer escapes those
 * while preserving intentional formatting (bold, italic, code, links).
 *
 * E1 experiment (2026-04-12): hypothesis is that this drops parse errors to 0
 * over 7 days. See projects/sentinel/E1-telegram-sanitizer-proposal.md.
 */

export interface SanitizeResult {
  text: string;
  /** Number of characters that were escaped */
  charsEscaped: number;
  /** Descriptions of what was escaped, for debug logging */
  escapedPatterns: string[];
}

/**
 * Sanitize a message for Telegram Markdown v1.
 *
 * @param text The raw message text
 * @param opts.aggressive If true, escape ALL special chars outside code blocks
 *   (used as 400-retry fallback). Default: false (context-aware mode).
 * @returns SanitizeResult with the sanitized text and metadata
 */
export function sanitizeTelegramMarkdown(
  text: string,
  opts?: { aggressive?: boolean },
): SanitizeResult {
  if (!text) return { text: '', charsEscaped: 0, escapedPatterns: [] };

  if (opts?.aggressive) {
    return aggressiveSanitize(text);
  }
  return contextAwareSanitize(text);
}

// Placeholder tokens for preserved regions (NUL byte + tag + index + NUL byte)
const TOKEN_PREFIX = '\x00';
const TOKEN_SUFFIX = '\x00';

function makeToken(tag: string, idx: number): string {
  return `${TOKEN_PREFIX}${tag}${idx}${TOKEN_SUFFIX}`;
}

const TOKEN_RE = new RegExp(`${TOKEN_PREFIX}(CB|IC|LN)(\\d+)${TOKEN_SUFFIX}`, 'g');

/**
 * Context-aware sanitization: escape problematic patterns while preserving
 * intentional Markdown formatting.
 */
function contextAwareSanitize(text: string): SanitizeResult {
  const preserved: string[] = [];
  let processed = text;
  let charsEscaped = 0;
  const escapedPatterns: string[] = [];

  // --- Phase 1: Extract and preserve regions that should not be touched ---

  // Preserve fenced code blocks (``` ... ```)
  processed = processed.replace(/```[\s\S]*?```/g, (match) => {
    preserved.push(match);
    return makeToken('CB', preserved.length - 1);
  });

  // Preserve inline code (` ... `)
  processed = processed.replace(/`[^`]+`/g, (match) => {
    preserved.push(match);
    return makeToken('IC', preserved.length - 1);
  });

  // Preserve well-formed links [text](url)
  processed = processed.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (match) => {
    preserved.push(match);
    return makeToken('LN', preserved.length - 1);
  });

  // --- Phase 2: Escape identifier-internal underscores ---
  // Pattern: alphanumeric_alphanumeric — almost certainly an identifier, not italic
  // Skip already-escaped underscores (preceded by \)
  processed = processed.replace(/(?<!\\)(?<=[a-zA-Z0-9])_(?=[a-zA-Z0-9])/g, () => {
    charsEscaped++;
    return '\\_';
  });
  if (charsEscaped > 0) {
    escapedPatterns.push(`${charsEscaped} identifier underscore(s)`);
  }

  // --- Phase 3: Fix unbalanced markers ---
  // After identifier escaping, count remaining unescaped specials.
  // Odd count = unmatched = parse error. Escape the last unmatched one.

  const underscoreBalance = fixUnbalanced(processed, '_');
  if (underscoreBalance.fixed) {
    processed = underscoreBalance.text;
    charsEscaped += underscoreBalance.count;
    escapedPatterns.push(`${underscoreBalance.count} unbalanced underscore(s)`);
  }

  const asteriskBalance = fixUnbalanced(processed, '*');
  if (asteriskBalance.fixed) {
    processed = asteriskBalance.text;
    charsEscaped += asteriskBalance.count;
    escapedPatterns.push(`${asteriskBalance.count} unbalanced asterisk(s)`);
  }

  // Unbalanced backticks (outside preserved code blocks)
  const backtickBalance = fixUnbalanced(processed, '`');
  if (backtickBalance.fixed) {
    processed = backtickBalance.text;
    charsEscaped += backtickBalance.count;
    escapedPatterns.push(`${backtickBalance.count} unbalanced backtick(s)`);
  }

  // Orphan [ without matching ](url)
  const bracketFix = fixOrphanBrackets(processed);
  if (bracketFix.fixed) {
    processed = bracketFix.text;
    charsEscaped += bracketFix.count;
    escapedPatterns.push(`${bracketFix.count} orphan bracket(s)`);
  }

  // --- Phase 4: Restore preserved regions ---
  processed = processed.replace(TOKEN_RE, (_, _tag, idx) => {
    return preserved[parseInt(idx)];
  });

  return { text: processed, charsEscaped, escapedPatterns };
}

/**
 * Aggressive sanitization: escape ALL special chars outside code blocks.
 * Used as the 400-retry fallback when context-aware mode missed something.
 */
function aggressiveSanitize(text: string): SanitizeResult {
  const preserved: string[] = [];
  let processed = text;
  let charsEscaped = 0;

  // Preserve fenced code blocks
  processed = processed.replace(/```[\s\S]*?```/g, (match) => {
    preserved.push(match);
    return makeToken('CB', preserved.length - 1);
  });

  // Preserve inline code
  processed = processed.replace(/`[^`]+`/g, (match) => {
    preserved.push(match);
    return makeToken('IC', preserved.length - 1);
  });

  // Escape everything that isn't already escaped
  processed = processed.replace(/(?<!\\)([_*\[\]])/g, () => {
    charsEscaped++;
    return '\\$1';
  });

  // Fix: the replace callback above doesn't have access to the match.
  // Re-do with proper replacement:
  charsEscaped = 0;
  // Reset and redo properly
  let resetProcessed = text;
  const resetPreserved: string[] = [];

  resetProcessed = resetProcessed.replace(/```[\s\S]*?```/g, (match) => {
    resetPreserved.push(match);
    return makeToken('CB', resetPreserved.length - 1);
  });

  resetProcessed = resetProcessed.replace(/`[^`]+`/g, (match) => {
    resetPreserved.push(match);
    return makeToken('IC', resetPreserved.length - 1);
  });

  resetProcessed = resetProcessed.replace(/(?<!\\)([_*\[\]])/g, (_match, char) => {
    charsEscaped++;
    return `\\${char}`;
  });

  // Restore preserved regions
  resetProcessed = resetProcessed.replace(TOKEN_RE, (_, _tag, idx) => {
    return resetPreserved[parseInt(idx)];
  });

  return {
    text: resetProcessed,
    charsEscaped,
    escapedPatterns: charsEscaped > 0 ? [`${charsEscaped} char(s) aggressively escaped`] : [],
  };
}

/**
 * Count unescaped occurrences of `char` in `text` (skipping placeholder tokens).
 * If odd, escape the last one to balance.
 */
function fixUnbalanced(
  text: string,
  char: string,
): { text: string; fixed: boolean; count: number } {
  // Build regex to find unescaped instances of the char
  const escaped = char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(?<!\\\\)${escaped}`, 'g');

  const matches: number[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    // Skip if inside a placeholder token
    const before = text.slice(Math.max(0, m.index - 5), m.index);
    if (before.includes(TOKEN_PREFIX)) continue;
    matches.push(m.index);
  }

  if (matches.length % 2 === 0) {
    return { text, fixed: false, count: 0 };
  }

  // Odd count: escape the last occurrence (least likely to be intentional start of a pair)
  const lastIdx = matches[matches.length - 1];
  const fixed =
    text.slice(0, lastIdx) + '\\' + text.slice(lastIdx);

  return { text: fixed, fixed: true, count: 1 };
}

/**
 * Find `[` that don't have a matching `](url)` and escape them.
 */
function fixOrphanBrackets(text: string): { text: string; fixed: boolean; count: number } {
  let count = 0;
  // Find all [ that are NOT followed eventually by ](
  // Strategy: find all [ positions, check if they're part of [text](url)
  const result = text.replace(/(?<!\\)\[(?![^\]]*\]\()/g, () => {
    count++;
    return '\\[';
  });

  return { text: result, fixed: count > 0, count };
}
