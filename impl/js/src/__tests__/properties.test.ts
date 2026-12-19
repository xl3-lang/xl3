import { describe, expect, it } from 'vitest';
import { canonicalString, compareValues, isEmpty, isTruthy } from '../functions.js';

// Property-based smoke tests. We do not pull in fast-check / hedgehog
// to avoid a new devDep; the generator below is deterministic via a
// linear-congruential seeded RNG so failures reproduce. Each test
// runs N=200 cases. If a case fails, the failing input is logged.
//
// What we're checking: invariants that should hold for any value
// the spec touches. A counterexample here means a real spec or
// impl bug.

const ITERATIONS = 200;

function makeRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    // Numerical Recipes LCG.
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

function pick<T>(rng: () => number, arr: T[]): T {
  return arr[Math.floor(rng() * arr.length)]!;
}

function randomValue(rng: () => number): unknown {
  const kind = pick(rng, [
    'null',
    'undef',
    'empty-str',
    'ws-str',
    'str',
    'int',
    'float',
    'zero',
    'neg',
    'true',
    'false',
    'date',
  ]);
  switch (kind) {
    case 'null':
      return null;
    case 'undef':
      return undefined;
    case 'empty-str':
      return '';
    case 'ws-str':
      return pick(rng, [' ', '\t', '   ', '\n']);
    case 'str':
      return pick(rng, ['hello', 'a', '123abc', 'TRUE', '0', 'false', 'café', '한글']);
    case 'int':
      return Math.floor(rng() * 1000);
    case 'float':
      return rng() * 100 - 50;
    case 'zero':
      return 0;
    case 'neg':
      return -Math.floor(rng() * 1000);
    case 'true':
      return true;
    case 'false':
      return false;
    case 'date':
      return new Date(
        Date.UTC(2020 + Math.floor(rng() * 10), Math.floor(rng() * 12), 1 + Math.floor(rng() * 28)),
      );
    default:
      return null;
  }
}

function fuzz(label: string, fn: (v: unknown, w: unknown, rng: () => number) => void): void {
  it(label, () => {
    for (let i = 0; i < ITERATIONS; i++) {
      const rng = makeRng(i * 0x9e3779b1);
      const a = randomValue(rng);
      const b = randomValue(rng);
      try {
        fn(a, b, rng);
      } catch (e) {
        const aDesc = JSON.stringify(a) ?? String(a);
        const bDesc = JSON.stringify(b) ?? String(b);
        throw new Error(
          `property failed at iter=${i} a=${aDesc} b=${bDesc}: ${(e as Error).message}`,
          { cause: e },
        );
      }
    }
  });
}

describe('properties — value model invariants', () => {
  fuzz('canonicalString never throws and always returns a string', (v) => {
    const s = canonicalString(v);
    expect(typeof s).toBe('string');
  });

  fuzz('canonicalString of empty values is the empty string (ADR-0007/0009)', (v) => {
    if (isEmpty(v)) {
      expect(canonicalString(v)).toBe('');
    }
  });

  fuzz('isTruthy false implies empty OR boolean false OR numeric 0 (ADR-0008)', (v) => {
    if (!isTruthy(v)) {
      const isStrictlyFalse = v === false || v === 0 || isEmpty(v);
      expect(isStrictlyFalse).toBe(true);
    }
  });

  fuzz('compareValues is total — only -1, 0, or +1', (a, b) => {
    const r = compareValues(a, b);
    expect([-1, 0, 1]).toContain(r);
  });

  fuzz('compareValues is reflexive (x compares 0 to itself)', (v) => {
    // Reflexivity is well-defined here because compareValues always
    // returns a definite ordering even for empty/empty (which compare 0).
    expect(compareValues(v, v)).toBe(0);
  });

  fuzz('compareValues is antisymmetric (sign flips on swap)', (a, b) => {
    const ab = compareValues(a, b);
    const ba = compareValues(b, a);
    expect(ab + ba).toBe(0);
  });

  fuzz('isEmpty is consistent with canonicalString === "" for non-numbers/booleans/dates', (v) => {
    if (typeof v === 'number' || typeof v === 'boolean' || v instanceof Date) return;
    expect(isEmpty(v)).toBe(canonicalString(v) === '');
  });

  fuzz('canonicalString of a finite number round-trips through Number()', (v) => {
    if (typeof v !== 'number' || !Number.isFinite(v)) return;
    const s = canonicalString(v);
    expect(Number(s)).toBe(v);
  });

  fuzz('canonicalString of TRUE/FALSE booleans is uppercase per ADR-0009', (v) => {
    if (v === true) expect(canonicalString(v)).toBe('TRUE');
    if (v === false) expect(canonicalString(v)).toBe('FALSE');
  });
});

// Characters from ASCII letters, Hangul below the surrogate block,
// U+E000-U+FFFF, the supplementary planes and the boundaries between
// them: where UTF-16 unit order and code-point order disagree. No
// whitespace or digits, length >= 1, so no string is empty or
// number-like and every pair reaches compareValues's string branch.
function randomText(rng: () => number): string {
  const length = 1 + Math.floor(rng() * 4);
  let s = '';
  for (let i = 0; i < length; i++) {
    const range = pick(rng, [
      [0x41, 0x5a],
      [0x61, 0x7a],
      [0xac00, 0xd7a3],
      [0xe000, 0xffff],
      [0x10000, 0x10ffff],
      [0xd7ff, 0xd7ff],
      [0xe000, 0xe000],
      [0xffff, 0xffff],
      [0x10000, 0x10000],
      [0x10ffff, 0x10ffff],
    ]);
    s += String.fromCodePoint(range[0]! + Math.floor(rng() * (range[1]! - range[0]! + 1)));
  }
  return s;
}

function codePoints(s: string): string {
  return Array.from(s, (c) => 'U+' + c.codePointAt(0)!.toString(16).toUpperCase()).join(' ');
}

function codePointOrder(a: string, b: string): number {
  const pa = Array.from(a, (c) => c.codePointAt(0)!);
  const pb = Array.from(b, (c) => c.codePointAt(0)!);
  for (let i = 0; i < Math.min(pa.length, pb.length); i++) {
    if (pa[i] !== pb[i]) return Math.sign(pa[i]! - pb[i]!);
  }
  return Math.sign(pa.length - pb.length);
}

describe('properties — text order (ADR-0009)', () => {
  it('compareValues orders strings by Unicode code point', () => {
    for (let i = 0; i < ITERATIONS; i++) {
      const rng = makeRng(i * 0x2545f491);
      const a = randomText(rng);
      // Half the pairs share a prefix (up to all of `a`, cut on code points)
      // so the difference falls past index 0 or in the length.
      const chars = Array.from(a);
      const prefix = chars.slice(0, Math.floor(rng() * (chars.length + 1))).join('');
      const b = rng() < 0.5 ? randomText(rng) : prefix + randomText(rng);
      expect(compareValues(a, b), `a=${codePoints(a)} b=${codePoints(b)}`).toBe(
        codePointOrder(a, b),
      );
    }
  });

  // Ill-formed UTF-16 (a lone surrogate, e.g. a JSON `\ud800` escape) has
  // no code-point order, but @sort still needs a consistent comparator.
  // Small unit pools so triples share prefixes and surrogates often meet.
  function randomUtf16(rng: () => number): string {
    const length = 1 + Math.floor(rng() * 3);
    let s = '';
    for (let i = 0; i < length; i++) {
      const high = pick(rng, [0xd800, 0xd801, 0xdbff]);
      const low = pick(rng, [0xdc00, 0xdfff]);
      const units = pick(rng, [
        [high],
        [low],
        [high, low],
        [pick(rng, [0xe000, 0xe400, 0xffff])],
        [0x61],
      ]);
      s += String.fromCharCode(...units);
    }
    return s;
  }

  function assertTotalOrder(a: string, b: string, c: string): void {
    const label = `a=${codePoints(a)} b=${codePoints(b)} c=${codePoints(c)}`;
    const ab = compareValues(a, b);
    const bc = compareValues(b, c);
    const ac = compareValues(a, c);
    expect(ab + compareValues(b, a), label).toBe(0);
    expect(bc + compareValues(c, b), label).toBe(0);
    expect(ac + compareValues(c, a), label).toBe(0);
    if (ab <= 0 && bc <= 0) expect(ac, label).toBeLessThanOrEqual(0);
    if (ab >= 0 && bc >= 0) expect(ac, label).toBeGreaterThanOrEqual(0);
  }

  it('compareValues is a total order over UTF-16 strings with lone surrogates', () => {
    assertTotalOrder('\uD800\uDC00', '\uD800\uE000', '\uD801');
    for (let i = 0; i < ITERATIONS; i++) {
      const rng = makeRng(i * 0x9e3779b1);
      const [a, b, c] = [randomUtf16(rng), randomUtf16(rng), randomUtf16(rng)];
      // Every ordering of the triple, so each transitivity chain is tried.
      for (const [x, y, z] of [
        [a, b, c],
        [a, c, b],
        [b, a, c],
        [b, c, a],
        [c, a, b],
        [c, b, a],
      ] as const) {
        assertTotalOrder(x, y, z);
      }
    }
  });
});

describe('properties — comparison transitivity (sampled)', () => {
  // Transitivity over THREE random values. With N=200 cases and 3
  // values each, this samples 600 triples — enough to catch a class
  // of bugs without exploding the runtime.
  it('compareValues is transitive across triples', () => {
    for (let i = 0; i < ITERATIONS; i++) {
      const rng = makeRng(i * 0xdeadbeef);
      const a = randomValue(rng);
      const b = randomValue(rng);
      const c = randomValue(rng);
      const ab = compareValues(a, b);
      const bc = compareValues(b, c);
      const ac = compareValues(a, c);
      // Transitivity: if a <= b and b <= c, then a <= c.
      if (ab <= 0 && bc <= 0) {
        expect(ac).toBeLessThanOrEqual(0);
      }
      if (ab >= 0 && bc >= 0) {
        expect(ac).toBeGreaterThanOrEqual(0);
      }
    }
  });
});
