import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';
import { writeHoldingRules } from '../cf-rule-writer.js';
import { convertJson } from '../index.js';

/**
 * #217: ExcelJS 4.4 reads `beginsWith`, `endsWith`, `notContainsText`,
 * `duplicateValues` and `uniqueValues` rules but writes nothing for them,
 * so they vanished from the output (ADR-0036 row 2 preserves conditional
 * formatting). It also drops the `text` attribute of text rules. The
 * rules are now written back over a marker that ExcelJS writes in their
 * place, and the three with a formula derived from the range's first cell
 * follow their range like `containsText` (ADR-0040 rule 7).
 */

const bold = { font: { bold: true } };

/** Excel's XML for each rule on a range whose first cell is `cell`. */
const RULES: Record<string, (cell: string) => string> = {
  beginsWith: (c) =>
    `<cfRule type="beginsWith" dxfId="0" priority="1" operator="beginsWith" text="Al"><formula>LEFT(${c},LEN("Al"))="Al"</formula></cfRule>`,
  endsWith: (c) =>
    `<cfRule type="endsWith" dxfId="0" priority="1" operator="endsWith" text="ta"><formula>RIGHT(${c},LEN("ta"))="ta"</formula></cfRule>`,
  notContainsText: (c) =>
    `<cfRule type="notContainsText" dxfId="0" priority="1" operator="notContains" text="Al"><formula>ISERROR(SEARCH("Al",${c}))</formula></cfRule>`,
  duplicateValues: () => '<cfRule type="duplicateValues" dxfId="0" priority="1"/>',
  uniqueValues: () => '<cfRule type="uniqueValues" dxfId="0" priority="1"/>',
};

/**
 * A template whose rules are written as Excel writes them: ExcelJS cannot
 * write these types, so each `expression` rule with the formula `R<n>` is
 * replaced in the sheet XML by `rules[n]`, which keeps the placeholder's
 * `dxfId`.
 */
async function template(
  build: (book: ExcelJS.Workbook) => void,
  rules: string[],
): Promise<ArrayBuffer> {
  const book = new ExcelJS.Workbook();
  build(book);
  const zip = await JSZip.loadAsync(await book.xlsx.writeBuffer());
  for (const part of zip.file(/^xl\/worksheets\/[^/]+\.xml$/)) {
    const xml = (await part.async('string')).replace(
      /<cfRule type="expression"([^>]*)><formula>R(\d+)<\/formula><\/cfRule>/g,
      (_m, attributes: string, n: string) => {
        // Keep the format that ExcelJS wrote for the placeholder's style.
        const dxf = /dxfId="\d+"/.exec(attributes)?.[0];
        const rule = rules[Number(n)]!;
        return dxf ? rule.replace(/dxfId="\d+"/, dxf) : rule;
      },
    );
    zip.file(part.name, xml);
  }
  return zip.generateAsync({ type: 'arraybuffer' });
}

/** A placeholder rule for {@link template}: replaced by `rules[n]`. */
function placeholder(n: number, style: unknown = bold) {
  return { type: 'expression', formulae: [`R${n}`], style } as ExcelJS.ConditionalFormattingRule;
}

const NAMES: [string, string][] = [
  ['x', 'Alpha'],
  ['x', 'Beta'],
  ['x', 'Gamma'],
];

async function render(buffer: ArrayBuffer, rows: [string, string][] = NAMES) {
  const out = await convertJson(buffer, {
    version: 'xl3-source-json/0.1',
    sources: { default: { headers: ['Kind', 'Name'], rows } },
  });
  return out;
}

/** Every `<conditionalFormatting>` element of each output sheet, by sheet name. */
async function cfXml(data: Uint8Array): Promise<Record<string, string[]>> {
  const zip = await JSZip.loadAsync(data);
  const workbookXml = await zip.file('xl/workbook.xml')!.async('string');
  const rels = await zip.file('xl/_rels/workbook.xml.rels')!.async('string');
  const result: Record<string, string[]> = {};
  const attr = (tag: string, name: string) => new RegExp(`\\b${name}="([^"]*)"`).exec(tag)?.[1];
  for (const [sheetTag] of workbookXml.matchAll(/<sheet\b[^>]*>/g)) {
    const name = attr(sheetTag, 'name');
    const rid = attr(sheetTag, 'r:id');
    const rel = [...rels.matchAll(/<Relationship\b[^>]*>/g)].find((m) => attr(m[0], 'Id') === rid);
    const target = rel ? (attr(rel[0], 'Target') ?? '') : '';
    const xml = await zip.file(`xl/${target.replace(/^\/?xl\//, '')}`)!.async('string');
    result[name!] = [
      ...xml.matchAll(/<conditionalFormatting[\s\S]*?<\/conditionalFormatting>/g),
    ].map((m) => m[0]);
  }
  return result;
}

/** The output read back by ExcelJS: each element's range and rules. */
async function cfModel(data: Uint8Array, sheet = 'Report') {
  const book = new ExcelJS.Workbook();
  await book.xlsx.load(data.buffer as ArrayBuffer);
  const ws = book.getWorksheet(sheet) as unknown as {
    conditionalFormattings: { ref: string; rules: Record<string, unknown>[] }[];
  };
  return ws.conditionalFormattings.map((cf) => ({
    ref: cf.ref,
    rules: cf.rules.map((r) => ({
      type: r.type,
      formula: (r.formulae as string[] | undefined)?.[0],
      bold: (r.style as { font?: { bold?: boolean } } | undefined)?.font?.bold,
    })),
  }));
}

const quote = (s: string) => s.replace(/"/g, '&quot;');

describe('#217 rule types ExcelJS cannot write are kept', () => {
  it.each(Object.entries(RULES))('%s stays and grows with its block', async (type, rule) => {
    const buffer = await template(
      (book) => {
        const s = book.addWorksheet('Report');
        s.getCell('A1').value = '{{ [Name] }}';
        s.addConditionalFormatting({ ref: 'A1', rules: [placeholder(0)] });
      },
      [rule('A1')],
    );
    const [file] = await render(buffer);
    const xml = (await cfXml(file!.data)).Report!;
    expect(xml).toHaveLength(1);
    // The same element Excel wrote, on the block's three records. The
    // formula names the first cell, which did not move.
    const written = rule('A1').replace(/dxfId="0"/, /dxfId="\d+"/.exec(xml[0]!)![0]);
    expect(xml[0]).toBe(`<conditionalFormatting sqref="A1:A3">${written}</conditionalFormatting>`);
    // Its format survives: the dxf it names is the template's bold font.
    expect(await cfModel(file!.data)).toEqual([
      { ref: 'A1:A3', rules: [expect.objectContaining({ type, bold: true })] },
    ]);
  });

  it.each(['beginsWith', 'endsWith', 'notContainsText'])(
    '%s moves off a removed directive row and names the new first cell',
    async (type) => {
      const buffer = await template(
        (book) => {
          const s = book.addWorksheet('Report');
          s.getCell('A1').value = '{{ @filter [Name] != "omit" }}';
          s.getCell('A2').value = '{{ [Name] }}';
          s.addConditionalFormatting({ ref: 'A2', rules: [placeholder(0)] });
        },
        [RULES[type]!('A2')],
      );
      const [file] = await render(buffer);
      expect(await cfModel(file!.data)).toEqual([
        {
          ref: 'A1:A3',
          rules: [
            { type, formula: /<formula>(.*)<\/formula>/.exec(RULES[type]!('A1'))![1], bold: true },
          ],
        },
      ]);
      // The text is still written for the moved rule.
      expect((await cfXml(file!.data)).Report![0]).toContain(' text="');
    },
  );

  it('moves with a block that an earlier block moved, and goes with a removed one', async () => {
    const buffer = await template(
      (book) => {
        const s = book.addWorksheet('Report');
        s.getCell('A1').value = '{{ @block A4:A4 }}';
        s.getCell('A2').value = '{{ @block A7:A7 }}';
        s.getCell('A3').value = '{{ @filter [Kind] = "x" }}';
        s.getCell('A4').value = '{{ [Name] }}';
        s.getCell('A5').value = 'sep';
        s.getCell('A6').value = '{{ @filter [Kind] = "y" }}';
        s.getCell('A7').value = '{{ [Name] }}';
        s.addConditionalFormatting({ ref: 'A4', rules: [placeholder(0)] });
        s.addConditionalFormatting({ ref: 'A7', rules: [placeholder(1)] });
      },
      // Template rows once the directive rows are gone: x on 1, sep on 2, y on 3.
      [RULES.beginsWith!('A4'), RULES.duplicateValues!('A7')],
    );
    const [both] = await render(buffer, [
      ['x', 'Alpha'],
      ['x', 'Beta'],
      ['y', 'Gamma'],
      ['y', 'Delta'],
    ]);
    expect(await cfModel(both!.data)).toEqual([
      {
        ref: 'A1:A2',
        rules: [{ type: 'beginsWith', formula: 'LEFT(A1,LEN("Al"))="Al"', bold: true }],
      },
      { ref: 'A4:A5', rules: [{ type: 'duplicateValues', formula: undefined, bold: true }] },
    ]);
    // No x record: the first block and its rule go, the second moves up.
    const [onlyY] = await render(buffer, [
      ['y', 'Gamma'],
      ['y', 'Delta'],
    ]);
    expect(await cfModel(onlyY!.data)).toEqual([
      { ref: 'A2:A3', rules: [{ type: 'duplicateValues', formula: undefined, bold: true }] },
    ]);
  });

  it('keeps each rule in place among others of the same element, with its priority', async () => {
    const buffer = await template(
      (book) => {
        const s = book.addWorksheet('Report');
        s.getCell('A1').value = '{{ [Name] }}';
        s.addConditionalFormatting({
          ref: 'A1',
          rules: [
            placeholder(0),
            { type: 'cellIs', operator: 'equal', formulae: ['"Beta"'], style: bold, priority: 2 },
            placeholder(1, { font: { italic: true } }),
          ] as ExcelJS.ConditionalFormattingRule[],
        });
      },
      [RULES.uniqueValues!('A1').replace('priority="1"', 'priority="3"'), RULES.endsWith!('A1')],
    );
    const [file] = await render(buffer);
    const [xml] = (await cfXml(file!.data)).Report!;
    expect(
      [...xml!.matchAll(/<cfRule type="(\w+)"[^>]*priority="(\d+)"/g)].map(
        (m) => `${m[1]}:${m[2]}`,
      ),
    ).toEqual(['uniqueValues:3', 'cellIs:2', 'endsWith:1']);
    const rules = (await cfModel(file!.data))[0]!.rules;
    expect(rules.map((r) => r.type)).toEqual(['uniqueValues', 'cellIs', 'endsWith']);
    expect(rules.map((r) => r.bold)).toEqual([true, true, undefined]);
  });

  it('keeps a rule with no format', async () => {
    const buffer = await template(
      (book) => {
        const s = book.addWorksheet('Report');
        s.getCell('A1').value = '{{ [Name] }}';
        s.addConditionalFormatting({ ref: 'A1', rules: [placeholder(0, undefined)] });
      },
      ['<cfRule type="duplicateValues" priority="1"/>'],
    );
    const [file] = await render(buffer);
    expect((await cfXml(file!.data)).Report).toEqual([
      '<conditionalFormatting sqref="A1:A3"><cfRule type="duplicateValues" priority="1"/></conditionalFormatting>',
    ]);
  });

  it('keeps the rules on every sheet cloned from one template sheet', async () => {
    const buffer = await template(
      (book) => {
        const s = book.addWorksheet('{{ Kind }}');
        s.getCell('A1').value = '{{ [Name] }}';
        s.addConditionalFormatting({ ref: 'A1', rules: [placeholder(0)] });
      },
      [RULES.notContainsText!('A1')],
    );
    const [file] = await render(buffer, [
      ['x', 'Alpha'],
      ['y', 'Beta'],
      ['y', 'Gamma'],
    ]);
    const xml = await cfXml(file!.data);
    expect(Object.keys(xml).sort()).toEqual(['x', 'y']);
    expect(xml.x![0]).toContain('sqref="A1"><cfRule type="notContainsText"');
    expect(xml.y![0]).toContain('sqref="A1:A2"><cfRule type="notContainsText"');
  });
});

describe('#217 the text of a text rule', () => {
  it('is written for containsText, which ExcelJS writes without it', async () => {
    const book = new ExcelJS.Workbook();
    const s = book.addWorksheet('Report');
    s.getCell('A1').value = '{{ [Name] }}';
    s.addConditionalFormatting({
      ref: 'A1',
      rules: [
        { type: 'containsText', operator: 'containsText', text: 'Al', style: bold },
      ] as ExcelJS.ConditionalFormattingRule[],
    });
    const [file] = await render((await book.xlsx.writeBuffer()) as ArrayBuffer);
    expect((await cfXml(file!.data)).Report![0]).toMatch(
      /<cfRule type="containsText" dxfId="\d+" priority="1" operator="containsText" text="Al"><formula>NOT\(ISERROR\(SEARCH\("Al",A1\)\)\)<\/formula><\/cfRule>/,
    );
  });

  it('keeps quotes, markup and a cell-like word', async () => {
    const literal = '"A2 ""x"" <&>"';
    const buffer = await template(
      (book) => {
        const s = book.addWorksheet('Report');
        s.getCell('A1').value = '{{ [Name] }}';
        s.addConditionalFormatting({ ref: 'A1', rules: [placeholder(0)] });
      },
      [
        `<cfRule type="beginsWith" dxfId="0" priority="1" operator="beginsWith" text="${quote('A2 "x" &lt;&amp;&gt;')}"><formula>LEFT(A1,LEN(${'"A2 ""x"" &lt;&amp;&gt;"'}))=${'"A2 ""x"" &lt;&amp;&gt;"'}</formula></cfRule>`,
      ],
    );
    const [file] = await render(buffer);
    const [xml] = (await cfXml(file!.data)).Report!;
    expect(xml).toContain(` text="A2 &quot;x&quot; &lt;&amp;&gt;"`);
    expect((await cfModel(file!.data))[0]!.rules[0]!.formula).toBe(
      `LEFT(A1,LEN(${literal}))=${literal}`,
    );
  });

  it('is left out when the formula is not the one Excel derives', async () => {
    const buffer = await template(
      (book) => {
        const s = book.addWorksheet('Report');
        s.getCell('A1').value = '{{ [Name] }}';
        s.addConditionalFormatting({ ref: 'A1', rules: [placeholder(0)] });
      },
      [
        '<cfRule type="beginsWith" dxfId="0" priority="1" operator="beginsWith" text="Al"><formula>LEFT(A1,2)="Al"</formula></cfRule>',
      ],
    );
    const [file] = await render(buffer);
    expect((await cfXml(file!.data)).Report![0]).toMatch(
      /<cfRule type="beginsWith" dxfId="\d+" priority="1" operator="beginsWith"><formula>LEFT\(A1,2\)="Al"<\/formula><\/cfRule>/,
    );
  });
});

describe('#217 writeHoldingRules', () => {
  it('leaves the model as it was, rule objects included', async () => {
    const buffer = await template(
      (book) => {
        const s = book.addWorksheet('Report');
        s.addConditionalFormatting({ ref: 'A1', rules: [placeholder(0)] });
      },
      [RULES.uniqueValues!('A1')],
    );
    const book = new ExcelJS.Workbook();
    await book.xlsx.load(buffer);
    const cfs = (
      book.getWorksheet('Report') as unknown as { conditionalFormattings: { rules: unknown[] }[] }
    ).conditionalFormattings;
    const before = cfs[0]!.rules[0];
    const { held } = await writeHoldingRules(book);
    expect(held).toHaveLength(1);
    expect(cfs[0]!.rules[0]).toBe(before);
    expect(cfs[0]!.rules[0]).toMatchObject({ type: 'uniqueValues' });
  });

  it('renders the same bytes twice', async () => {
    const buffer = await template(
      (book) => {
        const s = book.addWorksheet('Report');
        s.getCell('A1').value = '{{ [Name] }}';
        s.addConditionalFormatting({ ref: 'A1', rules: [placeholder(0), placeholder(1)] });
      },
      [
        RULES.beginsWith!('A1'),
        RULES.duplicateValues!('A1').replace('priority="1"', 'priority="2"'),
      ],
    );
    const [a] = await render(buffer);
    const [b] = await render(buffer);
    expect(Buffer.from(a!.data).equals(Buffer.from(b!.data))).toBe(true);
  });
});
