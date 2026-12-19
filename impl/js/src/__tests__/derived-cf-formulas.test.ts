import ExcelJS from 'exceljs';
import { describe, expect, it } from 'vitest';
import { convertJson } from '../index.js';

/**
 * #145: a `containsText` or `timePeriod` rule carries a formula that the
 * file derives from the first cell of its range (`SEARCH("Al",A2)`), not one
 * the author wrote. It names a relative row, so the #124 exemption for
 * row-anchored rules (ADR-0040 rule 6) left it on its template address
 * when a directive row above it was removed or its block moved: the rule
 * tested one record, and the wrong one. ADR-0040, third amendment: such a
 * rule moves with its range and names the range's new first cell.
 */

type Rule = ExcelJS.ConditionalFormattingRule;
type Ranges = { conditionalFormattings: { ref: string; rules: { formulae?: string[] }[] }[] };

const bold = { font: { bold: true } };

async function render(
  build: (sheet: ExcelJS.Worksheet) => void,
  rows: [string, string][] = [
    ['x', 'Alpha'],
    ['x', 'Beta'],
    ['x', 'Gamma'],
  ],
) {
  const template = new ExcelJS.Workbook();
  build(template.addWorksheet('Report'));
  const [file] = await convertJson((await template.xlsx.writeBuffer()) as ArrayBuffer, {
    version: 'xl3-source-json/0.1',
    sources: { default: { headers: ['Kind', 'Name'], rows } },
  });
  const output = new ExcelJS.Workbook();
  await output.xlsx.load(file!.data.buffer);
  const sheet = output.getWorksheet('Report')!;
  const cf = (sheet as unknown as Ranges).conditionalFormattings.map((c) => ({
    ref: c.ref,
    formulae: c.rules.map((r) => r.formulae?.[0]),
  }));
  const values: Record<string, unknown> = {};
  sheet.eachRow((row) =>
    row.eachCell((cell) => {
      values[cell.address] = cell.value;
    }),
  );
  return { cf, values };
}

/** `@filter` on row 1, the data row on row 2, one rule on `A2`. */
function underDirective(rule: Rule) {
  return (s: ExcelJS.Worksheet) => {
    s.getCell('A1').value = '{{ @filter [Name] != "omit" }}';
    s.getCell('A2').value = '{{ [Name] }}';
    s.addConditionalFormatting({ ref: 'A2', rules: [rule] });
  };
}

describe('#145 a formula the file derives follows its range', () => {
  it.each([
    [
      'containsText',
      { type: 'containsText', operator: 'containsText', text: 'Al' },
      'NOT(ISERROR(SEARCH("Al",A1)))',
    ],
    ['containsBlanks', { type: 'containsText', operator: 'containsBlanks' }, 'LEN(TRIM(A1))=0'],
    [
      'notContainsBlanks',
      { type: 'containsText', operator: 'notContainsBlanks' },
      'LEN(TRIM(A1))>0',
    ],
    ['containsErrors', { type: 'containsText', operator: 'containsErrors' }, 'ISERROR(A1)'],
    [
      'notContainsErrors',
      { type: 'containsText', operator: 'notContainsErrors' },
      'NOT(ISERROR(A1))',
    ],
    [
      'timePeriod lastWeek',
      { type: 'timePeriod', timePeriod: 'lastWeek' },
      'AND(TODAY()-ROUNDDOWN(A1,0)>=(WEEKDAY(TODAY())),TODAY()-ROUNDDOWN(A1,0)<(WEEKDAY(TODAY())+7))',
    ],
    ['timePeriod today', { type: 'timePeriod', timePeriod: 'today' }, 'FLOOR(A1,1)=TODAY()'],
  ])('%s moves off a removed directive row and covers every record', async (_l, rule, formula) => {
    const out = await render(underDirective({ priority: 1, style: bold, ...rule } as Rule));
    expect(out.values).toEqual({ A1: 'Alpha', A2: 'Beta', A3: 'Gamma' });
    expect(out.cf).toEqual([{ ref: 'A1:A3', formulae: [formula] }]);
  });

  it('keeps a text that contains quotes and a cell-like word', async () => {
    const rule = { type: 'containsText', operator: 'containsText', text: 'A2 ""x""' };
    const out = await render(underDirective({ priority: 1, style: bold, ...rule } as Rule));
    expect(out.cf).toEqual([{ ref: 'A1:A3', formulae: ['NOT(ISERROR(SEARCH("A2 ""x""",A1)))'] }]);
  });

  it('moves with a block that an earlier block moved, and goes with a removed one', async () => {
    const build = (s: ExcelJS.Worksheet) => {
      s.getCell('A1').value = '{{ @block A4:A4 }}';
      s.getCell('A2').value = '{{ @block A7:A7 }}';
      s.getCell('A3').value = '{{ @filter [Kind] = "x" }}';
      s.getCell('A4').value = 'x {{ [Name] }}';
      s.getCell('A5').value = 'sep';
      s.getCell('A6').value = '{{ @filter [Kind] = "y" }}';
      s.getCell('A7').value = 'y {{ [Name] }}';
      for (const row of [4, 7]) {
        s.addConditionalFormatting({
          ref: `A${row}`,
          rules: [
            { type: 'containsText', operator: 'containsText', text: 'x', style: bold } as Rule,
          ],
        });
      }
    };
    // Template rows once the directive rows are gone: x on 1, sep on 2, y on 3.
    const both = await render(build, [
      ['x', 'Alpha'],
      ['x', 'Beta'],
      ['y', 'Gamma'],
      ['y', 'Delta'],
    ]);
    expect(both.values).toEqual({
      A1: 'x Alpha',
      A2: 'x Beta',
      A3: 'sep',
      A4: 'y Gamma',
      A5: 'y Delta',
    });
    expect(both.cf).toEqual([
      { ref: 'A1:A2', formulae: ['NOT(ISERROR(SEARCH("x",A1)))'] },
      { ref: 'A4:A5', formulae: ['NOT(ISERROR(SEARCH("x",A4)))'] },
    ]);

    const noX = await render(build, [
      ['y', 'Gamma'],
      ['y', 'Delta'],
    ]);
    expect(noX.values).toEqual({ A1: 'sep', A2: 'y Gamma', A3: 'y Delta' });
    expect(noX.cf).toEqual([{ ref: 'A2:A3', formulae: ['NOT(ISERROR(SEARCH("x",A2)))'] }]);
  });

  it('leaves a formula that names another cell as authored', async () => {
    const rule = {
      type: 'containsText',
      operator: 'containsText',
      formulae: ['NOT(ISERROR(SEARCH("Al",B2)))'],
    };
    const out = await render(underDirective({ priority: 1, style: bold, ...rule } as Rule));
    expect(out.cf).toEqual([{ ref: 'A2', formulae: ['NOT(ISERROR(SEARCH("Al",B2)))'] }]);
  });

  it('leaves an element as authored when another of its rules names a relative row', async () => {
    const build = (s: ExcelJS.Worksheet) => {
      s.getCell('A1').value = '{{ @filter [Name] != "omit" }}';
      s.getCell('A2').value = '{{ [Name] }}';
      s.addConditionalFormatting({
        ref: 'A2',
        rules: [
          { type: 'containsText', operator: 'containsText', text: 'Al', style: bold } as Rule,
          { type: 'expression', formulae: ['LEN(A2)=4'], style: bold } as Rule,
        ],
      });
    };
    const out = await render(build);
    expect(out.cf).toEqual([
      { ref: 'A2', formulae: ['NOT(ISERROR(SEARCH("Al",A2)))', 'LEN(A2)=4'] },
    ]);
  });
});
