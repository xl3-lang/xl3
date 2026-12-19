import ExcelJS from 'exceljs';
import { describe, expect, it } from 'vitest';
import { compareCodePoints, compareValues } from '../functions.js';
import { convertJson } from '../index.js';

/**
 * #192: strings compare in Unicode code-point order (ADR-0009 rule 5),
 * not in JavaScript's UTF-16 code-unit order. The two differ when a
 * supplementary character (U+10000 and up, two code units starting
 * U+D800–U+DBFF) meets a character in U+E000–U+FFFF.
 */

/** Independent oracle: compare the strings' code points one by one. */
function oracle(a: string, b: string): -1 | 0 | 1 {
  const pa = [...a].map((c) => c.codePointAt(0)!);
  const pb = [...b].map((c) => c.codePointAt(0)!);
  for (let i = 0; i < Math.min(pa.length, pb.length); i++) {
    if (pa[i] !== pb[i]) return pa[i]! < pb[i]! ? -1 : 1;
  }
  return pa.length === pb.length ? 0 : pa.length < pb.length ? -1 : 1;
}

const GRINNING = '😀'; // U+1F600
const FULLWIDTH_Z = 'Ｚ'; // U+FF3A
const BOM = '\uFEFF';

describe('#192 compareCodePoints', () => {
  it.each([
    [GRINNING, FULLWIDTH_Z, 1],
    [FULLWIDTH_Z, GRINNING, -1],
    [GRINNING, BOM, 1],
    [BOM, GRINNING, -1],
    ['\uE000', GRINNING, -1],
    ['\uD7FF', GRINNING, -1],
    ['a😀', 'aＺ', 1],
    ['😀a', '😀b', -1],
    ['😀', '😁', -1], // same high surrogate, low surrogates differ
    ['𐀀', '😀', -1], // U+10000 against U+1F600
    ['A', 'B', -1],
    ['ab', 'abc', -1],
    ['abc', 'ab', 1],
    ['', 'a', -1],
    [GRINNING, GRINNING, 0],
  ])('%j against %j is %d', (a, b, expected) => {
    expect(compareCodePoints(a, b)).toBe(expected);
    expect(oracle(a, b)).toBe(expected);
  });

  it('orders lone surrogates by their own code point', () => {
    // A lone high surrogate followed by different characters in each.
    expect(compareCodePoints('\uD83Da', '\uD83Db')).toBe(-1);
    expect(compareCodePoints('\uD83D\uFF3A', '\uD83Da')).toBe(1);
    // A lone high surrogate against a pair that starts with it.
    expect(compareCodePoints('\uD83Dz', GRINNING)).toBe(-1);
    // A lone low surrogate against a BMP character above it.
    expect(compareCodePoints('\uDE00', '\uE000')).toBe(-1);
  });

  it('agrees with the oracle on random strings', () => {
    const pool = [
      'a',
      'Z',
      '\uD7FF',
      '\uE000',
      BOM,
      FULLWIDTH_Z,
      GRINNING,
      '😁',
      '𐀀',
      '\uD83D',
      '\uDE00',
    ];
    let seed = 192;
    const next = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31);
    const random = () =>
      Array.from({ length: next() % 5 }, () => pool[next() % pool.length]).join('');
    for (let n = 0; n < 5000; n++) {
      const a = random();
      const b = random();
      expect(compareCodePoints(a, b), `${JSON.stringify(a)} vs ${JSON.stringify(b)}`).toBe(
        oracle(a, b),
      );
    }
  });
});

describe('#192 compareValues keeps the other classes', () => {
  it.each([
    [2, 10, -1],
    ['2', '10', -1], // number-like strings compare as numbers
    [false, true, -1],
    [new Date(2020, 0, 1), new Date(2021, 0, 1), -1],
    ['', GRINNING, -1],
    [GRINNING, '', 1],
    ['', null, 0],
    [GRINNING, FULLWIDTH_Z, 1],
  ])('%j against %j is %d', (a, b, expected) => {
    expect(compareValues(a, b)).toBe(expected);
  });
});

async function render(cells: Record<string, string>, headers: string[], rows: unknown[][]) {
  const template = new ExcelJS.Workbook();
  const sheet = template.addWorksheet('Report');
  for (const [address, value] of Object.entries(cells)) sheet.getCell(address).value = value;
  const [file] = await convertJson((await template.xlsx.writeBuffer()) as ArrayBuffer, {
    version: 'xl3-source-json/0.1',
    sources: { default: { headers, rows } },
  });
  const output = new ExcelJS.Workbook();
  await output.xlsx.load(file!.data.buffer as ArrayBuffer);
  const values: unknown[] = [];
  output.getWorksheet('Report')!.eachRow((row) => values.push(row.getCell(1).value));
  return values;
}

describe('#192 templates order strings by code point', () => {
  it.each([
    [GRINNING, FULLWIDTH_Z, 'greater'],
    [FULLWIDTH_Z, GRINNING, 'less'],
    [GRINNING, BOM, 'greater'],
    [BOM, GRINNING, 'less'],
    ['A', 'B', 'less'],
  ])('IF(%j > %j)', async (a, b, expected) => {
    const values = await render(
      { A1: '{{ IF([A] > [B], "greater", "less") }}' },
      ['A', 'B'],
      [[a, b]],
    );
    expect(values).toEqual([expected]);
  });

  it.each([
    // U+FEFF < U+FF3A < U+1F600; UTF-16 order put 😀 (U+D83D …) first.
    ['asc', [3, 2, 1]],
    ['desc', [1, 2, 3]],
  ])('@sort %s', async (direction, expected) => {
    const values = await render(
      { A1: `{{ @sort [A] ${direction} }}`, A2: '{{ [ID] }}' },
      ['A', 'ID'],
      [
        [GRINNING, 1],
        [FULLWIDTH_Z, 2],
        [BOM, 3],
      ],
    );
    expect(values).toEqual(expected);
  });

  it('@filter with > on strings', async () => {
    const values = await render(
      { A1: `{{ @filter [A] > "${FULLWIDTH_Z}" }}`, A2: '{{ [ID] }}' },
      ['A', 'ID'],
      [
        [GRINNING, 1],
        [BOM, 2],
        ['a', 3],
      ],
    );
    expect(values).toEqual([1]);
  });
});
