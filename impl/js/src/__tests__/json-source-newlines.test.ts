import ExcelJS from 'exceljs';
import { describe, expect, it } from 'vitest';
import { convert, convertJson } from '../index.js';
import { readJsonSources } from '../json-source.js';

/**
 * #159: ADR-0041 rules 2-3 read CRLF and a lone CR in a source string as
 * LF. An .xlsx source got that from its XML parser, but a JSON source
 * passed the string through, so the same data compared differently by
 * input format: `IF([Raw] = [Normalized])` was "same" from XLSX and
 * "different" from JSON.
 */

type Source = { headers: string[]; rows: unknown[][] };

function read(value: string): unknown {
  const sources = readJsonSources(
    { version: 'xl3-source-json/0.1', sources: { default: { headers: ['A'], rows: [[value]] } } },
    [],
  );
  return sources.default!.rows[0]!.A;
}

describe('#159 a JSON source string reads its line ends as LF', () => {
  it.each([
    ['a\r\nb', 'a\nb'],
    ['a\rb', 'a\nb'],
    ['a\r\nb\rc\nd', 'a\nb\nc\nd'],
    ['a\r\r\nb', 'a\n\nb'], // a lone CR, then a CRLF: two line ends
    ['a\n\rb', 'a\n\nb'], // LF then a lone CR, not one CRLF
    ['\r\n a \r\n\r\n', '\n a \n\n'], // blank lines and spaces are kept
    ['a\nb', 'a\nb'],
    ['no newline', 'no newline'],
  ])('%j reads as %j', (raw, expected) => {
    expect(read(raw)).toBe(expected);
  });
});

/** Renders one template against the same sources given as XLSX and as JSON. */
async function both(
  build: (template: ExcelJS.Workbook) => void,
  sources: Record<string, Source>,
): Promise<{ xlsx: unknown[][]; json: unknown[][] }> {
  const template = new ExcelJS.Workbook();
  build(template);
  const tb = (await template.xlsx.writeBuffer()) as ArrayBuffer;

  const source = new ExcelJS.Workbook();
  for (const [name, { headers, rows }] of Object.entries(sources)) {
    source.addWorksheet(name === 'default' ? 'Raw' : name).addRows([headers, ...rows]);
  }
  const sb = (await source.xlsx.writeBuffer()) as ArrayBuffer;

  const read = async (files: { data: Uint8Array }[]) => {
    const output = new ExcelJS.Workbook();
    await output.xlsx.load(files[0]!.data.buffer as ArrayBuffer);
    const out: unknown[][] = [];
    output.getWorksheet('Report')!.eachRow((row) => out.push((row.values as unknown[]).slice(1)));
    return out;
  };
  return {
    xlsx: await read(await convert(tb, sb)),
    json: await read(await convertJson(tb, { version: 'xl3-source-json/0.1', sources })),
  };
}

const withLookup = (book: ExcelJS.Workbook) =>
  book.addWorksheet('__sources__').addRows([
    ['name', 'sheet'],
    ['Lookup', 'Lookup'],
  ]);

describe('#159 the same data compares the same from XLSX and JSON', () => {
  it('IF equality between a CRLF/CR value and its LF form', async () => {
    const out = await both(
      (t) => {
        t.addWorksheet('Report').getCell('A1').value =
          '{{ IF([Raw] = [Normalized], "same", "different") }}';
      },
      {
        default: {
          headers: ['Raw', 'Normalized'],
          rows: [
            ['a\r\nb\rc', 'a\nb\nc'],
            ['\r\n x \r\r\n', '\n x \n\n'],
            ['a\nb', 'a b'], // control: different values stay different
          ],
        },
      },
    );
    expect(out.json).toEqual([['same'], ['same'], ['different']]);
    expect(out.xlsx).toEqual(out.json);
  });

  it('XLOOKUP finds a key whatever its line ends', async () => {
    const out = await both(
      (t) => {
        withLookup(t);
        t.addWorksheet('Report').addRow([
          '{{ [Id] }}',
          '{{ XLOOKUP([Key], Lookup[Key], Lookup[Value], "none") }}',
        ]);
      },
      {
        default: {
          headers: ['Id', 'Key'],
          rows: [
            [1, 'x\r\ny'],
            [2, 'p\nq'],
            [3, 'x y'],
          ],
        },
        Lookup: {
          headers: ['Key', 'Value'],
          rows: [
            ['x\ny', 'found x'],
            ['p\r\nq', 'found p'],
          ],
        },
      },
    );
    expect(out.json).toEqual([
      [1, 'found x'],
      [2, 'found p'],
      [3, 'none'],
    ]);
    expect(out.xlsx).toEqual(out.json);
  });

  it('@join matches a key whatever its line ends', async () => {
    const out = await both(
      (t) => {
        withLookup(t);
        t.addWorksheet('Report').addRows([
          ['{{ @join Lookup on Lookup[Key] = default[Key] }}'],
          ['{{ [Id] }}', '{{ Lookup[Value] }}'],
        ]);
      },
      {
        default: {
          headers: ['Id', 'Key'],
          rows: [
            [1, 'x\ry'],
            [2, 'p\nq'],
          ],
        },
        Lookup: {
          headers: ['Key', 'Value'],
          rows: [
            ['x\ny', 'found x'],
            ['p\r\nq', 'found p'],
          ],
        },
      },
    );
    expect(out.json).toEqual([
      [1, 'found x'],
      [2, 'found p'],
    ]);
    expect(out.xlsx).toEqual(out.json);
  });
});
