import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';
import { convert, validateSource } from '../index.js';
import { readSource } from '../reader.js';

// #161: a hyperlink is metadata on a source cell. ExcelJS moves the cell's
// own value into `{ text, hyperlink }`; the reader must read `text` as it
// reads the same value without a link.

const URL = 'https://example.com';

/**
 * A source whose B2 (and optionally B1) carries a hyperlink. ExcelJS
 * writes the hyperlink relationship; the cell's XML is then replaced so
 * that the linked value can be any cell type. `dateStyle` gives B2 a date
 * number format.
 */
async function linkedSource(
  b2Xml: string,
  options: { date1904?: boolean; dateStyle?: boolean; b1Xml?: string } = {},
): Promise<ArrayBuffer> {
  const workbook = new ExcelJS.Workbook();
  workbook.properties.date1904 = options.date1904 ?? false;
  const sheet = workbook.addWorksheet('Raw');
  sheet.getCell('A1').value = 'ID';
  sheet.getCell('B1').value = options.b1Xml ? { text: 'Value', hyperlink: URL } : 'Value';
  sheet.getCell('A2').value = 1;
  sheet.getCell('B2').value = { text: 'placeholder', hyperlink: URL };
  if (options.dateStyle) sheet.getCell('B2').numFmt = 'yyyy-mm-dd';
  const zip = await JSZip.loadAsync(await workbook.xlsx.writeBuffer());
  const path = 'xl/worksheets/sheet1.xml';
  let xml = await zip.file(path)!.async('string');
  const replaceCell = (address: string, inner: string) => {
    const pattern = new RegExp(`<c r="${address}"([^>]*?)(?:/>|>.*?</c>)`);
    expect(xml).toMatch(pattern);
    xml = xml.replace(pattern, (_m, attrs: string) => {
      const style = / s="\d+"/.exec(attrs)?.[0] ?? '';
      return `<c r="${address}"${style}${inner}</c>`;
    });
  };
  replaceCell('B2', b2Xml);
  if (options.b1Xml) replaceCell('B1', options.b1Xml);
  zip.file(path, xml);
  const buffer = await zip.generateAsync({ type: 'uint8array' });
  return buffer.buffer.slice(
    buffer.byteOffset,
    buffer.byteOffset + buffer.byteLength,
  ) as ArrayBuffer;
}

async function templateBuffer(column = 'Value'): Promise<ArrayBuffer> {
  const workbook = new ExcelJS.Workbook();
  workbook
    .addWorksheet('Report')
    .addRow([`{{ [${column}] }}`, `{{ IF([${column}] = "Alpha", "same", "different") }}`]);
  return (await workbook.xlsx.writeBuffer()) as ArrayBuffer;
}

async function outputRow(template: ArrayBuffer, source: ArrayBuffer): Promise<unknown[]> {
  const [file] = await convert(template, source, { engine: 'js' });
  const output = new ExcelJS.Workbook();
  await output.xlsx.load(file!.data.buffer);
  const row = output.worksheets[0]!.getRow(1);
  return [row.getCell(1).value, row.getCell(2).value];
}

describe('source cells with a hyperlink', () => {
  it('reads the text of a linked string and compares it like the plain string', async () => {
    const workbook = new ExcelJS.Workbook();
    workbook.addWorksheet('Raw').addRows([['Value'], [{ text: 'Alpha', hyperlink: URL }]]);
    const source = (await workbook.xlsx.writeBuffer()) as ArrayBuffer;
    const template = await templateBuffer();

    expect((await readSource(source, 'Raw')).rows).toEqual([{ Value: 'Alpha' }]);
    expect((await validateSource(template, source, { depth: 'full' })).ok).toBe(true);
    expect(await outputRow(template, source)).toEqual(['Alpha', 'same']);
  });

  it('filters a linked string like the plain string', async () => {
    const workbook = new ExcelJS.Workbook();
    workbook.addWorksheet('Raw').addRows([
      ['Value', 'Amount'],
      [{ text: 'Alpha', hyperlink: URL }, 1],
      ['Beta', 2],
    ]);
    const source = (await workbook.xlsx.writeBuffer()) as ArrayBuffer;
    const template = new ExcelJS.Workbook();
    template
      .addWorksheet('Report')
      .addRows([['{{ @filter [Value] = "Alpha" }}'], ['{{ [Value] }}', '{{ [Amount] }}']]);
    const [file] = await convert((await template.xlsx.writeBuffer()) as ArrayBuffer, source, {
      engine: 'js',
    });
    const output = new ExcelJS.Workbook();
    await output.xlsx.load(file!.data.buffer);
    const sheet = output.worksheets[0]!;
    expect([sheet.getCell('A1').value, sheet.getCell('B1').value]).toEqual(['Alpha', 1]);
    expect(sheet.rowCount).toBe(1);
  });

  it.each([
    ['an inline rich text', ' t="inlineStr"><is><r><t>Al</t></r><r><t>pha</t></r></is>', 'Alpha'],
    ['a number', '><v>42</v>', 42],
    ['zero', '><v>0</v>', 0],
    ['a Boolean', ' t="b"><v>0</v>', false],
    ['an error', ' t="e"><v>#N/A</v>', ''],
    ['a formula cache', ' t="str"><f>"Al"&amp;"pha"</f><v>Alpha</v>', 'Alpha'],
    ['a numeric formula cache', '><f>40+2</f><v>42</v>', 42],
    ['an empty cell', '>', ''],
  ])('reads the value of %s', async (_label, b2Xml, expected) => {
    const source = await linkedSource(b2Xml);
    expect((await readSource(source, 'Raw')).rows[0]?.Value).toBe(expected);
  });

  for (const date1904 of [false, true]) {
    it(`reads a date under a date format with date1904=${date1904}`, async () => {
      const source = await linkedSource('><v>46023</v>', { date1904, dateStyle: true });
      const expected = new Date(Math.round((46023 - 25569 + (date1904 ? 1462 : 0)) * 86400000));
      expect((await readSource(source, 'Raw')).rows[0]?.Value).toEqual(expected);
      const [value] = await outputRow(await templateBuffer(), source);
      expect(value).toEqual(expected);
    });
  }

  it('reads a linked header', async () => {
    const source = await linkedSource('><v>7</v>', {
      b1Xml: ' t="inlineStr"><is><t>Amount</t></is>',
    });
    const template = await templateBuffer('Amount');
    expect((await readSource(source, 'Raw')).headers).toEqual(['ID', 'Amount']);
    expect((await validateSource(template, source, { depth: 'full' })).ok).toBe(true);
    expect(await outputRow(template, source)).toEqual([7, 'different']);
  });
});
