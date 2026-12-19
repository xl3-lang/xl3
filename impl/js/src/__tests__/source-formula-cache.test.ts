import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';
import { convert, validateSource } from '../index.js';
import { readSource } from '../reader.js';

const NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';

// Hand-authored OOXML: the input cache types do not depend on ExcelJS's writer.
async function sourceBuffer(
  cells: string,
  date1904 = false,
  header?: string,
): Promise<ArrayBuffer> {
  const zip = new JSZip();
  zip.file(
    '[Content_Types].xml',
    `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>`,
  );
  zip.file(
    '_rels/.rels',
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>',
  );
  zip.file(
    'xl/workbook.xml',
    `<workbook xmlns="${NS}" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><workbookPr date1904="${date1904 ? 1 : 0}"/><sheets><sheet name="Raw" sheetId="1" r:id="rId1"/></sheets></workbook>`,
  );
  zip.file(
    'xl/_rels/workbook.xml.rels',
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>',
  );
  zip.file(
    'xl/styles.xml',
    `<styleSheet xmlns="${NS}"><fonts count="1"><font/></fonts><fills count="1"><fill><patternFill patternType="none"/></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="14" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/></cellXfs></styleSheet>`,
  );
  zip.file(
    'xl/worksheets/sheet1.xml',
    `<worksheet xmlns="${NS}"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>ID</t></is></c>${header ?? '<c r="B1" t="inlineStr"><is><t>Value</t></is></c>'}</row><row r="2"><c r="A2"><v>1</v></c>${cells}</row></sheetData></worksheet>`,
  );
  const buffer = await zip.generateAsync({ type: 'uint8array' });
  return buffer.buffer.slice(
    buffer.byteOffset,
    buffer.byteOffset + buffer.byteLength,
  ) as ArrayBuffer;
}

async function templateBuffer(column = 'Value'): Promise<ArrayBuffer> {
  const workbook = new ExcelJS.Workbook();
  workbook.addWorksheet('Report').addRow(['{{ [ID] }}', `{{ [${column}] }}`]);
  return (await workbook.xlsx.writeBuffer()) as ArrayBuffer;
}

describe('source formula cached values', () => {
  for (const date1904 of [false, true]) {
    for (const style of ['', ' s="1"']) {
      it.each([
        ['str', '"Alpha"', 'Alpha &amp; Beta', 'Alpha & Beta'],
        ['e', 'NA()', '#N/A', ''],
        ['b', '1=2', '0', false],
        ['b', '1=1', '1', true],
      ])(
        'preserves %s cache with style=%s and date1904=' + date1904,
        async (type, formula, cache, expected) => {
          const source = await sourceBuffer(
            `<c r="B2" t="${type}"${style}><f>${formula}</f><v>${cache}</v></c>`,
            date1904,
          );
          const template = await templateBuffer();
          expect((await readSource(source, 'Raw')).rows[0]?.Value).toBe(expected);
          expect((await validateSource(template, source, { depth: 'full' })).ok).toBe(true);
          const [file] = await convert(template, source, { engine: 'js' });
          const output = new ExcelJS.Workbook();
          await output.xlsx.load(file!.data.buffer);
          expect(output.worksheets[0]!.getCell('B1').value).toBe(expected);
          const xml = await (
            await JSZip.loadAsync(file!.data)
          )
            .file('xl/worksheets/sheet1.xml')!
            .async('string');
          expect(xml).not.toMatch(/<v>(?:NaN|-?Infinity)<\/v>/);
        },
      );
    }

    it('retains numeric/date formula cache interpretation in date1904=' + date1904, async () => {
      for (const cache of [0, 46023]) {
        const source = await sourceBuffer(
          `<c r="B2" s="1"><f>${cache}</f><v>${cache}</v></c>`,
          date1904,
        );
        const expected = new Date(Math.round((cache - 25569 + (date1904 ? 1462 : 0)) * 86400000));
        expect((await readSource(source, 'Raw')).rows[0]?.Value).toEqual(expected);
        const [file] = await convert(await templateBuffer(), source, { engine: 'js' });
        const output = new ExcelJS.Workbook();
        await output.xlsx.load(file!.data.buffer);
        expect(output.worksheets[0]!.getCell('B1').value).toEqual(expected);
      }
    });
  }

  it.each([
    [0, '', '1-1'],
    [false, ' t="b"', '1=2'],
    [2, '', '1+1'],
  ])('preserves data and header cache %s', async (expected, type, formula) => {
    const cache = expected === false ? 0 : expected;
    const source = await sourceBuffer(`<c r="B2"${type}><f>${formula}</f><v>${cache}</v></c>`);
    const template = await templateBuffer();
    expect((await readSource(source, 'Raw')).rows[0]?.Value).toBe(expected);
    expect((await validateSource(template, source, { depth: 'full' })).ok).toBe(true);
    const [file] = await convert(template, source, { engine: 'js' });
    const output = new ExcelJS.Workbook();
    await output.xlsx.load(file!.data.buffer);
    expect(output.worksheets[0]!.getCell('B1').value).toBe(expected);

    const header = `<c r="B1"${type}><f>${formula}</f><v>${cache}</v></c>`;
    const headerSource = await sourceBuffer('<c r="B2"><v>7</v></c>', false, header);
    const headerTemplate = await templateBuffer(String(expected));
    expect((await readSource(headerSource, 'Raw')).headers).toEqual(['ID', String(expected)]);
    expect((await validateSource(headerTemplate, headerSource, { depth: 'full' })).ok).toBe(true);
    const [headerFile] = await convert(headerTemplate, headerSource, { engine: 'js' });
    await output.xlsx.load(headerFile!.data.buffer);
    expect(output.worksheets[0]!.getCell('B1').value).toBe(7);
  });

  it('still rejects genuinely absent data and header caches', async () => {
    for (const header of [false, true]) {
      const source = await sourceBuffer(
        header ? '<c r="B2"><v>7</v></c>' : '<c r="B2"><f>1-1</f></c>',
        false,
        header ? '<c r="B1"><f>1-1</f></c>' : undefined,
      );
      const template = await templateBuffer();
      const validation = await validateSource(template, source, { depth: 'full' });
      expect(validation.ok).toBe(false);
      expect(validation.diagnostics).toContainEqual(
        expect.objectContaining({ code: 'xl3/cell/formula-no-cache' }),
      );
      await expect(convert(template, source, { engine: 'js' })).rejects.toMatchObject({
        code: 'xl3/cell/formula-no-cache',
      });
    }
  });

  // #208: neither shape has a `formula` or `sharedFormula` key in
  // ExcelJS's cell value; a falsy cache leaves the value an empty object.
  const keylessFormulas = [
    ['a shared-formula slave whose master is missing', '<f t="shared" si="3"/>'],
    ['a data table master', '<f t="dataTable" ref="B2:B3" dt2D="0" dtr="0" r1="A1"/>'],
  ];

  describe.each(keylessFormulas)('a cached value of %s', (_label, formula) => {
    it.each([
      [42, '', '42'],
      [0, '', '0'],
      [false, ' t="b"', '0'],
      ['Alpha', ' t="str"', 'Alpha'],
    ])('reads %s from a data cell', async (expected, type, cache) => {
      const source = await sourceBuffer(`<c r="B2"${type}>${formula}<v>${cache}</v></c>`);
      const template = await templateBuffer();
      expect((await readSource(source, 'Raw')).rows[0]?.Value).toBe(expected);
      expect((await validateSource(template, source, { depth: 'full' })).ok).toBe(true);
      const [file] = await convert(template, source, { engine: 'js' });
      const output = new ExcelJS.Workbook();
      await output.xlsx.load(file!.data.buffer);
      expect(output.worksheets[0]!.getCell('B1').value).toBe(expected);
    });

    it('reads a header', async () => {
      const header = `<c r="B1" t="str">${formula.replace('B2:B3', 'B1:B2')}<v>Amount</v></c>`;
      const source = await sourceBuffer('<c r="B2"><v>7</v></c>', false, header);
      const template = await templateBuffer('Amount');
      expect((await readSource(source, 'Raw')).headers).toEqual(['ID', 'Amount']);
      expect((await validateSource(template, source, { depth: 'full' })).ok).toBe(true);
      const [file] = await convert(template, source, { engine: 'js' });
      const output = new ExcelJS.Workbook();
      await output.xlsx.load(file!.data.buffer);
      expect(output.worksheets[0]!.getCell('B1').value).toBe(7);
    });

    it('still rejects a missing cache', async () => {
      const source = await sourceBuffer(`<c r="B2">${formula}</c>`);
      await expect(convert(await templateBuffer(), source, { engine: 'js' })).rejects.toMatchObject(
        { code: 'xl3/cell/formula-no-cache' },
      );
    });
  });

  it('reads falsy caches through merged-cell masters', async () => {
    const source = new ExcelJS.Workbook();
    const sheet = source.addWorksheet('Raw');
    sheet.addRows([['ID', 'Value'], [1, { formula: '1=2', result: false }], [2]]);
    sheet.mergeCells('B2:B3');
    const data = await readSource((await source.xlsx.writeBuffer()) as ArrayBuffer, 'Raw');
    expect(data.rows).toEqual([
      { ID: 1, Value: false },
      { ID: 2, Value: false },
    ]);
  });

  it('does not let an empty cell hide the next typed formula during loading', async () => {
    const source = await sourceBuffer(
      '<c r="B2" s="1"/><c r="C2" t="str" s="1"><f>"Alpha"</f><v>Alpha</v></c>',
      false,
      '<c r="B1" t="inlineStr"><is><t>Blank</t></is></c><c r="C1" t="inlineStr"><is><t>Value</t></is></c>',
    );
    expect((await readSource(source, 'Raw')).rows).toEqual([{ ID: 1, Blank: '', Value: 'Alpha' }]);
  });
});
