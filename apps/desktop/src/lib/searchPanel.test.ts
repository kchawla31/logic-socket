import { SearchQuery } from '@codemirror/search';
import { EditorState } from '@codemirror/state';
import { describe, expect, it } from 'vitest';

import { findMarks, jsonEscapePattern, searchHint, setFindMarks } from './searchPanel';

describe('jsonEscapePattern', () => {
  it('matches a real newline and the JSON escape \\n', () => {
    const pattern = jsonEscapePattern('\\n');
    expect(pattern).toBe('(?:\\\\n|\\n)');
    const doc = '{\n  "a": "hello\\nworld"\n}';
    const found = doc.match(new RegExp(pattern, 'g'));
    expect(found).toEqual(['\n', '\\n', '\n']);
  });

  it('leaves a doubled backslash as the JSON escape only', () => {
    const pattern = jsonEscapePattern('\\\\n');
    expect(pattern).toBe('\\\\n');
    const doc = '{\n  "a": "hello\\nworld"\n}';
    expect(doc.match(new RegExp(pattern, 'g'))).toEqual(['\\n']);
  });

  it('does not rewrite escapes inside a character class', () => {
    expect(jsonEscapePattern('[\\n]')).toBe('[\\n]');
    expect(jsonEscapePattern('a\\tb')).toBe('a(?:\\\\t|\\t)b');
  });

  it('replaces a line break and the JSON escape together', () => {
    const doc = '{\n  "a": "hello\\nworld"\n}';
    const replaced = doc.replace(new RegExp(jsonEscapePattern('\\n'), 'g'), ' ');
    expect(replaced).toBe('{   "a": "hello world" }');
    const onlyEscape = doc.replace(new RegExp(jsonEscapePattern('\\\\n'), 'g'), ' ');
    expect(onlyEscape).toBe('{\n  "a": "hello world"\n}');
  });

  it('finds both forms through the editor search', () => {
    const doc = '{\n  "a": "hello\\nworld"\n}';
    const state = EditorState.create({ doc });
    const query = new SearchQuery({ search: jsonEscapePattern('\\n'), regexp: true, replace: ' ' });
    const hits: string[] = [];
    const cursor = query.getCursor(state);
    for (let item = cursor.next(); !item.done; item = cursor.next()) {
      hits.push(state.sliceDoc(item.value.from, item.value.to));
    }
    expect(hits.filter(hit => hit === '\n')).toHaveLength(2);
    expect(hits.filter(hit => hit === '\\n')).toHaveLength(1);
    expect(query.valid).toBe(true);
  });
});

describe('searchHint', () => {
  it('explains JSON escapes only when the pattern uses a backslash', () => {
    expect(searchHint('name', true, true, true)).toBeNull();
    expect(searchHint('\\n', true, true, true)).toContain('JSON');
    expect(searchHint('(\\n', true, true, false)).toBe('That regular expression is not valid.');
  });
});

function collectMarks(state: EditorState): Array<{ from: number; to: number; className: string }> {
  const out: Array<{ from: number; to: number; className: string }> = [];
  state.field(findMarks).between(0, state.doc.length, (from, to, deco) => {
    out.push({ from, to, className: String(deco.spec.class ?? '') });
  });
  return out;
}

it('findMarks', () => {
  let state = EditorState.create({ doc: 'alpha beta alpha gamma alpha', extensions: [findMarks] });
  expect(collectMarks(state)).toEqual([]);

  state = state.update({
    effects: setFindMarks.of({
      ranges: [
        { from: 0, to: 5 },
        { from: 11, to: 16 },
        { from: 23, to: 28 },
      ],
      active: 1,
    }),
  }).state;

  expect(collectMarks(state)).toEqual([
    { from: 0, to: 5, className: 'cm-ls-find' },
    { from: 11, to: 16, className: 'cm-ls-find cm-ls-find-active' },
    { from: 23, to: 28, className: 'cm-ls-find' },
  ]);

  state = state.update({ effects: setFindMarks.of({ ranges: [], active: -1 }) }).state;
  expect(collectMarks(state)).toEqual([]);
});

describe('findMarks', () => {
  it('starts empty and creates decorations when setFindMarks is dispatched', () => {
    let state = EditorState.create({ doc: 'alpha beta alpha gamma alpha', extensions: [findMarks] });
    expect(collectMarks(state)).toEqual([]);

    state = state.update({
      effects: setFindMarks.of({
        ranges: [
          { from: 0, to: 5 },
          { from: 11, to: 16 },
          { from: 23, to: 28 },
        ],
        active: 1,
      }),
    }).state;

    expect(collectMarks(state)).toEqual([
      { from: 0, to: 5, className: 'cm-ls-find' },
      { from: 11, to: 16, className: 'cm-ls-find cm-ls-find-active' },
      { from: 23, to: 28, className: 'cm-ls-find' },
    ]);
  });

  it('moves the active class to the requested range and supports no active range', () => {
    let state = EditorState.create({ doc: 'foo bar foo', extensions: [findMarks] });
    const ranges = [
      { from: 0, to: 3 },
      { from: 8, to: 11 },
    ];

    state = state.update({ effects: setFindMarks.of({ ranges, active: 0 }) }).state;
    expect(collectMarks(state)).toEqual([
      { from: 0, to: 3, className: 'cm-ls-find cm-ls-find-active' },
      { from: 8, to: 11, className: 'cm-ls-find' },
    ]);

    state = state.update({ effects: setFindMarks.of({ ranges, active: -1 }) }).state;
    expect(collectMarks(state)).toEqual([
      { from: 0, to: 3, className: 'cm-ls-find' },
      { from: 8, to: 11, className: 'cm-ls-find' },
    ]);
  });

  it('clears all decorations when given an empty range list', () => {
    let state = EditorState.create({ doc: 'one two one', extensions: [findMarks] });
    state = state.update({
      effects: setFindMarks.of({
        ranges: [
          { from: 0, to: 3 },
          { from: 8, to: 11 },
        ],
        active: 0,
      }),
    }).state;
    expect(collectMarks(state)).toHaveLength(2);

    state = state.update({ effects: setFindMarks.of({ ranges: [], active: -1 }) }).state;
    expect(collectMarks(state)).toEqual([]);
  });

  it('maps existing decorations across document changes', () => {
    let state = EditorState.create({ doc: 'hello world', extensions: [findMarks] });
    state = state.update({
      effects: setFindMarks.of({ ranges: [{ from: 6, to: 11 }], active: 0 }),
    }).state;

    state = state.update({ changes: { from: 0, insert: '>> ' } }).state;
    expect(collectMarks(state)).toEqual([{ from: 9, to: 14, className: 'cm-ls-find cm-ls-find-active' }]);
  });

  it('skips empty or out-of-bounds ranges without throwing', () => {
    let state = EditorState.create({ doc: 'abc', extensions: [findMarks] });
    state = state.update({
      effects: setFindMarks.of({
        ranges: [
          { from: -1, to: 1 },
          { from: 1, to: 1 },
          { from: 0, to: 2 },
          { from: 2, to: 10 },
        ],
        active: 2,
      }),
    }).state;

    expect(collectMarks(state)).toEqual([{ from: 0, to: 2, className: 'cm-ls-find cm-ls-find-active' }]);
  });
});
