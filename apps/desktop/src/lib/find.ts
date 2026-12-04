import { jsonEscapePattern } from './searchPanel';

export interface FindQuery {
  text: string;
  caseSensitive: boolean;
  regexp: boolean;
  wholeWord: boolean;
}

export interface TextMatch {
  from: number;
  to: number;
}

export const FIND_LIMIT = 999;

export interface JsonMatch {
  path: string;
  part: 'key' | 'value';
  from: number;
  to: number;
}

const REGEX_SPECIALS = /[.*+?^${}()|[\]\\]/g;
const IDENTIFIER_KEY = /^[A-Za-z_$][\w$]*$/;

/** Pattern source shared with the Rust `response_find` command. Null when the query is empty. */
export function findPattern(q: FindQuery, jsonEscapes: boolean): string | null {
  if (!q.text) return null;
  const base = q.regexp
    ? jsonEscapes
      ? jsonEscapePattern(q.text)
      : q.text
    : q.text.replace(REGEX_SPECIALS, '\\$&');
  return q.wholeWord ? `\\b(?:${base})\\b` : base;
}

/** Compiled `g` (+`i`) RegExp, or `{ error }` for an invalid pattern. */
export function buildMatcher(q: FindQuery, jsonEscapes: boolean): RegExp | { error: string } | null {
  const pattern = findPattern(q, jsonEscapes);
  if (pattern === null) return null;
  try {
    return new RegExp(pattern, q.caseSensitive ? 'g' : 'gi');
  } catch (err) {
    if (err instanceof SyntaxError) {
      return { error: 'That regular expression is not valid.' };
    }
    throw err;
  }
}

/** All matches in `text`, skipping zero-length matches, stopping at `limit`. */
export function findAll(re: RegExp, text: string, limit = FIND_LIMIT): TextMatch[] {
  if (limit <= 0 || !text) return [];
  const rx = re.global ? re : new RegExp(re.source, `${re.flags}g`);
  rx.lastIndex = 0;
  const matches: TextMatch[] = [];
  let m: RegExpExecArray | null;
  while (matches.length < limit && (m = rx.exec(text)) !== null) {
    if (m[0].length === 0) {
      if (rx.lastIndex >= text.length) break;
      rx.lastIndex += 1;
      continue;
    }
    matches.push({ from: m.index, to: m.index + m[0].length });
  }
  rx.lastIndex = 0;
  return matches;
}

/** Matches across several strings (header rows, console lines) with one global index. */
export function findInRows(
  re: RegExp,
  rows: readonly string[],
  limit = FIND_LIMIT,
): { perRow: TextMatch[][]; offsets: number[]; total: number } {
  const perRow: TextMatch[][] = [];
  const offsets: number[] = [];
  let total = 0;
  for (const row of rows) {
    offsets.push(total);
    const remaining = limit - total;
    if (remaining <= 0) {
      perRow.push([]);
      continue;
    }
    const found = findAll(re, row, remaining);
    perRow.push(found);
    total += found.length;
  }
  return { perRow, offsets, total };
}

/** JSON path rules, matching JsonNode so search and tree rendering use the same strings. */
export function childPath(parent: string, key: string, isArray: boolean): string {
  if (isArray) return `${parent}[${key}]`;
  return IDENTIFIER_KEY.test(key) ? `${parent}.${key}` : `${parent}["${key}"]`;
}

/**
 * True when `path` is strictly inside `ancestor`: it starts with it AND the next character
 * is `.` or `[`. So `$.ab` is not inside `$.a`.
 */
export function isDescendantPath(path: string, ancestor: string): boolean {
  if (!ancestor || path.length <= ancestor.length || !path.startsWith(ancestor)) return false;
  const next = path[ancestor.length];
  return next === '.' || next === '[';
}

/**
 * Depth-first, document-order walk of a parsed JSON value.
 * Keys are matched against the key text and primitives against JSON.stringify(v),
 * matching what JsonNode renders. `ancestors` holds every container path that
 * must be open for a match to be visible.
 */
export function jsonMatches(
  value: unknown,
  re: RegExp,
  limit = FIND_LIMIT,
): { matches: JsonMatch[]; ancestors: Set<string> } {
  const matches: JsonMatch[] = [];
  const ancestors = new Set<string>();
  if (limit <= 0) return { matches, ancestors };

  const addAncestors = (chain: readonly string[]) => {
    for (const p of chain) ancestors.add(p);
  };

  const walk = (v: unknown, path: string, parentChain: string[]) => {
    if (matches.length >= limit) return;
    if (v === null || typeof v !== 'object') {
      const text = JSON.stringify(v);
      if (text === undefined) return;
      const found = findAll(re, text, limit - matches.length);
      if (found.length > 0) {
        addAncestors(parentChain);
        for (const m of found) {
          matches.push({ path, part: 'value', from: m.from, to: m.to });
        }
      }
      return;
    }

    parentChain.push(path);
    if (Array.isArray(v)) {
      for (let i = 0; i < v.length && matches.length < limit; i += 1) {
        walk(v[i], childPath(path, String(i), true), parentChain);
      }
    } else {
      for (const [k, cv] of Object.entries(v as Record<string, unknown>)) {
        if (matches.length >= limit) break;
        const nextPath = childPath(path, k, false);
        const keyFound = findAll(re, k, limit - matches.length);
        if (keyFound.length > 0) {
          addAncestors(parentChain);
          for (const m of keyFound) {
            matches.push({ path: nextPath, part: 'key', from: m.from, to: m.to });
          }
        }
        if (matches.length < limit) {
          walk(cv, nextPath, parentChain);
        }
      }
    }
    parentChain.pop();
  };

  walk(value, '$', []);
  return { matches, ancestors };
}

/**
 * Next active index. Wraps around in a full body; in a partial window, stepping
 * past the end (or stepping when total is 0) returns 'handoff'.
 */
export function nextIndex(active: number, total: number, partial: boolean): number | 'handoff' {
  if (total <= 0) return partial ? 'handoff' : 0;
  if (active + 1 >= total) return partial ? 'handoff' : 0;
  return active < 0 ? 0 : active + 1;
}

/**
 * Previous active index. Wraps around in a full body; in a partial window, stepping
 * past the start (or stepping when total is 0) returns 'handoff'.
 */
export function prevIndex(active: number, total: number, partial: boolean): number | 'handoff' {
  if (total <= 0) return partial ? 'handoff' : 0;
  if (active <= 0) return partial ? 'handoff' : total - 1;
  return Math.min(active - 1, total - 1);
}

/** The active index after `total` changes: clamped to `total - 1`, 0 when empty. */
export function clampIndex(active: number, total: number): number {
  if (total <= 0) return 0;
  return Math.max(0, Math.min(active, total - 1));
}

/**
 * The Raw-tab match to make active after a full-body hand-off: the first match whose
 * `from >= charIndex`, else the last match, else -1.
 */
export function handoff(matches: readonly TextMatch[], charIndex: number): number {
  if (matches.length === 0) return -1;
  const idx = matches.findIndex(m => m.from >= charIndex);
  return idx >= 0 ? idx : matches.length - 1;
}

/** Converts a UTF-8 byte offset inside `text` to a UTF-16 index. */
export function byteToCharIndex(text: string, byteOffset: number): number {
  if (byteOffset <= 0) return 0;
  let bytes = 0;
  let i = 0;
  while (i < text.length && bytes < byteOffset) {
    const cp = text.codePointAt(i)!;
    const charBytes = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
    if (bytes + charBytes > byteOffset) break;
    bytes += charBytes;
    i += cp > 0xffff ? 2 : 1;
  }
  return i;
}

/** UTF-8 length of a string, for byte offsets into the full body. */
export function utf8Length(text: string): number {
  return new TextEncoder().encode(text).length;
}

/** The child index of each container on the way to `path`, so the tree can show rows past its limit. */
export function revealChain(root: unknown, path: string): Map<string, number> {
  const out = new Map<string, number>();
  const token = /\.([A-Za-z_$][\w$]*)|\[(\d+)\]|\["(.*?)"\]/y;
  token.lastIndex = 1;
  let at = '$';
  let cur = root;
  while (token.lastIndex < path.length && cur !== null && typeof cur === 'object') {
    const m = token.exec(path);
    if (!m) break;
    const isArray = Array.isArray(cur);
    const key = m[1] ?? m[2] ?? m[3];
    out.set(at, isArray ? Number(key) : Object.keys(cur).indexOf(key));
    at = childPath(at, key, isArray);
    cur = (cur as Record<string, unknown>)[key];
  }
  return out;
}
