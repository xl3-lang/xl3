import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';
import { convertJson } from '../index.js';
import { functions } from '../functions.js';

async function outputFor(expression: string, numFmt = 'General', values = [9e307, 9e307]) {
  const template = new ExcelJS.Workbook();
  const cell = template.addWorksheet('Report').getCell('A1');
  cell.value = `{{ ${expression} }}`;
  cell.numFmt = numFmt;
  const files = await convertJson(
    (await template.xlsx.writeBuffer()) as ArrayBuffer,
    {
      version: 'xl3-source-json/0.1',
      sources: { default: { headers: ['A'], rows: values.map((n) => [n]) } },
    },
    { engine: 'js' },
  );
  const output = new ExcelJS.Workbook();
  await output.xlsx.load(files[0]!.data.buffer);
  const xml = await (
    await JSZip.loadAsync(files[0]!.data)
  )
    .file('xl/worksheets/sheet1.xml')!
    .async('string');
  expect(xml).not.toMatch(/<v>(?:NaN|-?Infinity)<\/v>/);
  return output.worksheets[0]!.getCell('A1').value;
}

describe('finite computed values', () => {
  it('preserves a representable average even when the sum overflows', async () => {
    expect(await outputFor('AVERAGE([A])')).toBe(9e307);
    expect(await outputFor('AVERAGE([A])', '0.00', [-9e307, -9e307])).toBe(-9e307);
    expect(await outputFor('AVERAGE([A])', 'General', [1e308, 1e308, -1e308, -1e308])).toBe(0);
  });

  for (const format of ['General', '0.00', 'yyyy-mm-dd', '@']) {
    it.each(['[A] * 2', 'SUM([A])', '[A] + [A]', '[A] / 0.1', 'ROUND([A] * 1.9, -308)'])(
      'maps nonfinite %s to empty for ' + format,
      async (expression) => {
        expect(await outputFor(expression, format)).toBe('');
      },
    );
  }

  // #209: an overflowed result used to become empty, which the next
  // operator coerced to 0: `[A] * [A] - 1` gave -1 without an error.
  it.each([
    ['[A] * [A] - 1', [1e200]],
    ['1 + [A] * [A]', [1e200]],
    ['([A] * [A]) / 2', [1e200]],
    ['[A] * [A] * 0', [1e200]],
    ['SUM([A]) + 5', [1e308, 1e308]],
    ['SUM([A]) * 1', [1e308, 1e308]],
    ['ROUND([A] * [A], 2) + 1', [1e200]],
    ['ABS([A] * [A]) + 1', [1e200]],
  ])('rejects arithmetic on the overflowed result in %s', async (expression, values) => {
    await expect(outputFor(expression, 'General', values)).rejects.toMatchObject({
      code: 'xl3/eval/operand-coercion',
      message: expect.stringContaining('overflowed'),
    });
  });

  // #218: a comparison or a condition read the overflowed result as empty
  // and picked the opposite branch: `IF([A] * [A] > 0, ...)` was "small".
  it.each([
    'IF([A] * [A] > 0, "big", "small")',
    'IF([A] * [A] < 0, "neg", "pos")',
    'IF([A] * [A] = "", "empty", "not")',
    'IF([A] * [A] != 0, "nonzero", "zero")',
    'IF([A] * [A], "t", "f")',
    'IFS([A] * [A] > 0, "big", TRUE, "other")',
    'IFS(FALSE, "no", [A] * [A], "yes")',
  ])('rejects a comparison or condition on the overflowed result in %s', async (expression) => {
    await expect(outputFor(expression, 'General', [1e200])).rejects.toMatchObject({
      code: 'xl3/eval/operand-coercion',
      message: expect.stringMatching(/overflowed.*IFEMPTY/),
    });
  });

  it('names the operator or function in the message', async () => {
    for (const [expression, where] of [
      ['[A] * [A] - 1', 'Operator "-"'],
      ['IF([A] * [A] >= 1, 1, 0)', 'Operator ">="'],
      ['IF([A] * [A], 1, 0)', 'The IF() condition'],
      ['IFS(FALSE, 1, [A] * [A], 2)', 'IFS() condition 2'],
    ]) {
      await expect(outputFor(expression!, 'General', [1e200])).rejects.toThrow(where!);
    }
  });

  it('rejects an overflowed XLOOKUP lookup value', async () => {
    const template = new ExcelJS.Workbook();
    template.addWorksheet('__sources__').addRows([
      ['name', 'sheet'],
      ['Rates', 'Rates'],
    ]);
    template.addWorksheet('Report').getCell('A1').value =
      '{{ XLOOKUP([A] * [A], Rates[Key], Rates[Rate], "none") }}';
    await expect(
      convertJson(
        (await template.xlsx.writeBuffer()) as ArrayBuffer,
        {
          version: 'xl3-source-json/0.1',
          sources: {
            default: { headers: ['A'], rows: [[1e200]] },
            Rates: { headers: ['Key', 'Rate'], rows: [['', 1]] },
          },
        },
        { engine: 'js' },
      ),
    ).rejects.toMatchObject({
      code: 'xl3/eval/operand-coercion',
      message: expect.stringContaining('XLOOKUP() lookup value'),
    });
  });

  it.each([
    ['[A] * [A]', ''],
    ['ROUND([A] * [A], 2)', ''],
    ['TEXT([A] * [A], "0.00")', ''],
    ['IFEMPTY([A] * [A], "none")', 'none'],
    ['IFEMPTY([A] * [A], 0) + 1', 1],
    ['IF(IFEMPTY([A] * [A], 0) > 0, "big", "small")', 'small'],
    ['ISBLANK([A] * [A])', true],
    ['[A] * [A] & "x"', 'x'],
  ])('reads the overflowed result in %s as empty', async (expression, expected) => {
    expect(await outputFor(expression, 'General', [1e200])).toBe(expected);
  });

  it('does not overflow intermediate decimal scaling in ROUND', async () => {
    expect(await outputFor('ROUND(1.25, 309)')).toBe(1.25);
    expect(await outputFor('ROUND(1.25, -309)')).toBe(0);
    expect(await outputFor('ROUND([A], 2)')).toBe(9e307);
    expect(functions.ROUND!(-2.5, 0)).toBe(-3);
  });

  it('keeps normal arithmetic, aggregates, rounding, and date rollover', async () => {
    expect(await outputFor('[A] * 2', '0.00', [90])).toBe(180);
    expect(await outputFor('AVERAGE([A])', 'General', [90, 90])).toBe(90);
    expect(await outputFor('ROUND(1.25, 1)')).toBe(1.3);
    expect(await outputFor('DATE(2026, 2, 30)')).toEqual(new Date('2026-03-02T00:00:00Z'));
    expect(await outputFor('1 / 0')).toEqual({ error: '#DIV/0!' });
  });

  it.each([
    'DATE(999999, 1, 1)',
    'EOMONTH(DATE(2026, 1, 1), 999999999)',
    'EDATE(DATE(2026, 1, 1), 999999999)',
  ])('rejects invalid Date from %s using the existing type error', async (expression) => {
    await expect(outputFor(expression)).rejects.toMatchObject({ code: 'xl3/eval/type-mismatch' });
  });

  it('rejects a date format conversion outside the valid Date range', async () => {
    await expect(outputFor('[A]', 'yyyy-mm-dd')).rejects.toMatchObject({
      code: 'xl3/eval/type-mismatch',
    });
  });
});
