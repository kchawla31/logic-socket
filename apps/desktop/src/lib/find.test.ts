import { describe, expect, it } from 'vitest';

import {
  buildMatcher,
  childPath,
  clampIndex,
  FIND_LIMIT,
  findAll,
  findInRows,
  findPattern,
  handoff,
  revealChain,
  utf8Length,
  jsonMatches,
  nextIndex,
  prevIndex,
  type FindQuery,
} from './find';

const q = (text: string, opts: Partial<Omit<FindQuery, 'text'>> = {}): FindQuery => ({
  text,
  caseSensitive: false,
  regexp: false,
  wholeWord: false,
  ...opts,
});

describe('findPattern', () => {
  it('returns null for an empty query', () => {
    expect(findPattern(q(''), false)).toBeNull();
    expect(findPattern(q('', { regexp: true, wholeWord: true }), true)).toBeNull();
  });

  it('escapes literal regex specials', () => {
    expect(findPattern(q('a.b'), false)).toBe('a\\.b');
    expect(findPattern(q('$x'), false)).toBe('\\$x');
    expect(findPattern(q('(1)'), false)).toBe('\\(1\\)');
    expect(findPattern(q('a+b*c?^|[]\\{}'), false)).toBe('a\\+b\\*c\\?\\^\\|\\[\\]\\\\\\{\\}');
  });

  it('applies jsonEscapePattern only in regex + JSON mode', () => {
    expect(findPattern(q('\\n', { regexp: true }), true)).toBe('(?:\\\\n|\\n)');
    expect(findPattern(q('\\n', { regexp: true }), false)).toBe('\\n');
    expect(findPattern(q('\\n', { regexp: false }), true)).toBe('\\\\n');
  });

  it('wraps with word boundaries when wholeWord is enabled', () => {
    expect(findPattern(q('foo', { wholeWord: true }), false)).toBe('\\b(?:foo)\\b');
    expect(findPattern(q('a|b', { regexp: true, wholeWord: true }), false)).toBe('\\b(?:a|b)\\b');
  });
});

describe('buildMatcher', () => {
  it('returns null for an empty query', () => {
    expect(buildMatcher(q(''), false)).toBeNull();
  });

  it('sets case sensitivity flags', () => {
    const ci = buildMatcher(q('Hello'), false);
    const cs = buildMatcher(q('Hello', { caseSensitive: true }), false);
    expect(ci).toBeInstanceOf(RegExp);
    expect(cs).toBeInstanceOf(RegExp);
    expect((ci as RegExp).flags).toBe('gi');
    expect((cs as RegExp).flags).toBe('g');
    expect(findAll(ci as RegExp, 'hello HELLO')).toHaveLength(2);
    expect(findAll(cs as RegExp, 'hello HELLO')).toHaveLength(0);
  });

  it('returns an error object for an invalid regex', () => {
    expect(buildMatcher(q('(unclosed', { regexp: true }), false)).toEqual({
      error: 'That regular expression is not valid.',
    });
    expect(buildMatcher(q('[abc', { regexp: true, wholeWord: true }), true)).toEqual({
      error: 'That regular expression is not valid.',
    });
  });

  it('matches whole words and JSON escapes', () => {
    const word = buildMatcher(q('cat', { wholeWord: true }), false) as RegExp;
    expect(findAll(word, 'cat scatter catalog cat')).toEqual([
      { from: 0, to: 3 },
      { from: 20, to: 23 },
    ]);

    const nl = buildMatcher(q('\\n', { regexp: true }), true) as RegExp;
    expect(findAll(nl, '{\n  "a": "x\\ny"\n}')).toHaveLength(3);
  });
});

describe('findAll', () => {
  it('advances past each match on overlapping candidates', () => {
    expect(findAll(/aa/g, 'aaaa')).toEqual([
      { from: 0, to: 2 },
      { from: 2, to: 4 },
    ]);
    expect(findAll(/aa/g, 'aaaaa')).toEqual([
      { from: 0, to: 2 },
      { from: 2, to: 4 },
    ]);
  });

  it('handles zero-length patterns without looping forever', () => {
    expect(findAll(/^/g, 'abc')).toEqual([]);
    expect(findAll(/$/g, 'abc')).toEqual([]);
    expect(findAll(/a*/g, 'aba')).toEqual([
      { from: 0, to: 1 },
      { from: 2, to: 3 },
    ]);
    expect(findAll(/a*/g, '')).toEqual([]);
  });

  it('stops at FIND_LIMIT (999) by default and respects a custom limit', () => {
    expect(FIND_LIMIT).toBe(999);
    expect(findAll(/a/g, 'a'.repeat(1500))).toHaveLength(999);
    expect(findAll(/a/g, 'aaaaa', 3)).toEqual([
      { from: 0, to: 1 },
      { from: 1, to: 2 },
      { from: 2, to: 3 },
    ]);
    expect(findAll(/a/g, 'aaaaa', 0)).toEqual([]);
  });

  it('resets lastIndex before scanning', () => {
    const re = /x/g;
    re.lastIndex = 5;
    expect(findAll(re, 'x_x')).toEqual([
      { from: 0, to: 1 },
      { from: 2, to: 3 },
    ]);
  });
});

describe('findInRows', () => {
  it('keeps one continuous global index and accurate offsets across rows', () => {
    const res = findInRows(/foo/gi, ['Foo bar foo', 'none here', 'FOO', 'a foo b foo']);
    expect(res.total).toBe(5);
    expect(res.offsets).toEqual([0, 2, 2, 3]);
    expect(res.perRow).toEqual([
      [
        { from: 0, to: 3 },
        { from: 8, to: 11 },
      ],
      [],
      [{ from: 0, to: 3 }],
      [
        { from: 2, to: 5 },
        { from: 8, to: 11 },
      ],
    ]);
  });

  it('enforces the global limit across rows while preserving row arrays', () => {
    const res = findInRows(/a/g, ['a a', 'a a', 'a'], 3);
    expect(res.total).toBe(3);
    expect(res.offsets).toEqual([0, 2, 3]);
    expect(res.perRow).toEqual([
      [
        { from: 0, to: 1 },
        { from: 2, to: 3 },
      ],
      [{ from: 0, to: 1 }],
      [],
    ]);
  });
});

describe('childPath', () => {
  it('matches the JsonNode path formatting rules', () => {
    expect(childPath('$', '0', true)).toBe('$[0]');
    expect(childPath('$.slides', '12', true)).toBe('$.slides[12]');
    expect(childPath('$', 'slideshow', false)).toBe('$.slideshow');
    expect(childPath('$', '_a$1', false)).toBe('$._a$1');
    expect(childPath('$', '$id', false)).toBe('$.$id');
    expect(childPath('$', 'a-b', false)).toBe('$["a-b"]');
    expect(childPath('$', 'a b', false)).toBe('$["a b"]');
    expect(childPath('$', 'a.b', false)).toBe('$["a.b"]');
    expect(childPath('$', '0', false)).toBe('$["0"]');
    expect(childPath('$', '', false)).toBe('$[""]');
  });
});

describe('jsonMatches', () => {
  const sample = {
    slideshow: {
      author: 'Yours Truly',
      slides: [{ title: 'Wake up' }],
    },
  };

  it('matches primitive values and records ancestor containers', () => {
    const res = jsonMatches(sample, /Truly/g);
    expect(res.matches).toEqual([{ path: '$.slideshow.author', part: 'value', from: 7, to: 12 }]);
    expect(res.ancestors).toEqual(new Set(['$', '$.slideshow']));
  });

  it('matches keys in nested array objects and collects all ancestor paths', () => {
    const res = jsonMatches(sample, /title/g);
    expect(res.matches).toEqual([{ path: '$.slideshow.slides[0].title', part: 'key', from: 0, to: 5 }]);
    expect(res.ancestors).toEqual(new Set(['$', '$.slideshow', '$.slideshow.slides', '$.slideshow.slides[0]']));
  });

  it('matches numbers, booleans, null, and quoted string values', () => {
    const doc = { ok: true, count: 42, empty: null, msg: 'hello' };
    expect(jsonMatches(doc, /true/g).matches).toEqual([{ path: '$.ok', part: 'value', from: 0, to: 4 }]);
    expect(jsonMatches(doc, /42/g).matches).toEqual([{ path: '$.count', part: 'value', from: 0, to: 2 }]);
    expect(jsonMatches(doc, /null/g).matches).toEqual([{ path: '$.empty', part: 'value', from: 0, to: 4 }]);
    expect(jsonMatches(doc, /"hello"/g).matches).toEqual([{ path: '$.msg', part: 'value', from: 0, to: 7 }]);
  });

  it('uses bracket notation for non-identifier keys', () => {
    const doc = { 'a-b': { 'c d': 1 } };
    const res = jsonMatches(doc, /c d/g);
    expect(res.matches).toEqual([{ path: '$["a-b"]["c d"]', part: 'key', from: 0, to: 3 }]);
    expect(res.ancestors).toEqual(new Set(['$', '$["a-b"]']));
  });

  it('walks in document order and respects the match limit', () => {
    const doc = { x: 'x', nested: [{ x: 1 }, { y: 'x' }] };
    const all = jsonMatches(doc, /x/g);
    expect(all.matches.map(m => `${m.path}:${m.part}`)).toEqual([
      '$.x:key',
      '$.x:value',
      '$.nested[0].x:key',
      '$.nested[1].y:value',
    ]);

    const limited = jsonMatches(doc, /x/g, 2);
    expect(limited.matches).toHaveLength(2);
    expect(limited.ancestors).toEqual(new Set(['$']));
  });

  it('handles a root primitive value', () => {
    const res = jsonMatches('root-val', /val/g);
    expect(res.matches).toEqual([{ path: '$', part: 'value', from: 6, to: 9 }]);
    expect(res.ancestors.size).toBe(0);
  });
});

it('raw and preview give the same count for a literal query', () => {
  const doc = {
    slideshow: {
      author: 'Yours Truly',
      date: 'date of publication',
      active: true,
      count: 42,
      empty: null,
      slides: [
        { title: 'Wake up to WonderWidgets!', type: 'all', score: 0 },
        {
          items: ['Why <em>WonderWidgets</em> are great', 'Who <em>buys</em> WonderWidgets'],
          title: 'Overview',
          type: 'all',
          score: 1,
        },
      ],
      title: 'Sample Slide Show',
    },
  };
  const raw = JSON.stringify(doc, null, 2);
  const queries: FindQuery[] = [
    q('Sample'),
    q('title'),
    q('WonderWidgets'),
    q('WonderWidgets', { caseSensitive: true }),
    q('all', { wholeWord: true }),
    q('true'),
    q('42'),
    q('null'),
    q('0'),
    q('Yours Truly'),
  ];
  for (const query of queries) {
    const re = buildMatcher(query, true) as RegExp;
    const rawCount = findAll(re, raw).length;
    const previewCount = jsonMatches(doc, re).matches.length;
    expect(previewCount, `query=${JSON.stringify(query)}`).toBe(rawCount);
    expect(rawCount, `query=${JSON.stringify(query)}`).toBeGreaterThan(0);
  }
});

describe('nextIndex and prevIndex', () => {
  it('wraps around in a full body', () => {
    expect(nextIndex(0, 3, false)).toBe(1);
    expect(nextIndex(2, 3, false)).toBe(0);
    expect(nextIndex(0, 1, false)).toBe(0);
    expect(nextIndex(0, 0, false)).toBe(0);

    expect(prevIndex(2, 3, false)).toBe(1);
    expect(prevIndex(0, 3, false)).toBe(2);
    expect(prevIndex(0, 1, false)).toBe(0);
    expect(prevIndex(0, 0, false)).toBe(0);
  });

  it('returns handoff past either end or on total 0 in a partial window', () => {
    expect(nextIndex(0, 3, true)).toBe(1);
    expect(nextIndex(2, 3, true)).toBe('handoff');
    expect(nextIndex(0, 1, true)).toBe('handoff');
    expect(nextIndex(0, 0, true)).toBe('handoff');

    expect(prevIndex(2, 3, true)).toBe(1);
    expect(prevIndex(0, 3, true)).toBe('handoff');
    expect(prevIndex(0, 1, true)).toBe('handoff');
    expect(prevIndex(0, 0, true)).toBe('handoff');
  });
});

describe('clampIndex and handoff', () => {
  it('clamps active index into [0, total - 1] and returns 0 when empty', () => {
    expect(clampIndex(0, 0)).toBe(0);
    expect(clampIndex(5, 0)).toBe(0);
    expect(clampIndex(-2, 0)).toBe(0);
    expect(clampIndex(-1, 4)).toBe(0);
    expect(clampIndex(2, 5)).toBe(2);
    expect(clampIndex(5, 5)).toBe(4);
    expect(clampIndex(10, 3)).toBe(2);
  });

  it('selects the first match at or after charIndex, else last, else -1', () => {
    const matches = [
      { from: 2, to: 5 },
      { from: 10, to: 13 },
      { from: 20, to: 23 },
    ];
    expect(handoff(matches, 0)).toBe(0);
    expect(handoff(matches, 10)).toBe(1);
    expect(handoff(matches, 7)).toBe(1);
    expect(handoff(matches, 25)).toBe(2);
    expect(handoff([], 0)).toBe(-1);
  });
});

describe('utf8Length', () => {
  it('counts UTF-8 bytes, not UTF-16 units', () => {
    expect(utf8Length('abc')).toBe(3);
    expect(utf8Length('héllo')).toBe(6);
    expect(utf8Length('€')).toBe(3);
    expect(utf8Length('😀')).toBe(4);
  });
});

describe('revealChain', () => {
  const value = { slideshow: { 'a-b': 1, slides: Array.from({ length: 300 }, (_, i) => ({ title: `t${i}` })) } };

  it('gives the child index of each container down to the path', () => {
    const chain = revealChain(value, '$.slideshow.slides[250].title');
    expect([...chain]).toEqual([
      ['$', 0],
      ['$.slideshow', 1],
      ['$.slideshow.slides', 250],
      ['$.slideshow.slides[250]', 0],
    ]);
  });

  it('follows bracketed keys', () => {
    expect([...revealChain(value, '$.slideshow["a-b"]')]).toEqual([
      ['$', 0],
      ['$.slideshow', 0],
    ]);
  });

  it('stops at a primitive or the root', () => {
    expect(revealChain(value, '$').size).toBe(0);
    expect(revealChain(42, '$.x').size).toBe(0);
  });
});
