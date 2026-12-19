import ExcelJS from 'exceljs';
import { describe, expect, it } from 'vitest';
import { sanitizeSheetName } from '../excel-document.js';
import { convertJson, previewJson } from '../index.js';

/**
 * #157: the planner cut a sheet name to 31 code points, but Excel's limit
 * (and ExcelJS, which writes it) counts 31 UTF-16 code units. ExcelJS cut
 * the planned name again, through an emoji's surrogate pair (`�` in the
 * output), and two planned names that only differed past that point
 * collided in the writer with an uncoded "Worksheet name already exists".
 * The planner now produces the name the writer keeps.
 */

const E = '😀'; // two UTF-16 code units

describe('#157 sanitizeSheetName', () => {
  it.each([
    ['31 ASCII characters are kept', 'a'.repeat(31), 'a'.repeat(31)],
    ['32 ASCII characters are cut to 31', 'a'.repeat(32), 'a'.repeat(31)],
    ['15 emoji and one letter fill 31 units', E.repeat(15) + 'A', E.repeat(15) + 'A'],
    ['16 emoji are cut before the 16th', E.repeat(16), E.repeat(15)],
    ['15 emoji and two letters keep one letter', E.repeat(15) + 'AB', E.repeat(15) + 'A'],
    ['14 emoji and two letters are kept', E.repeat(14) + 'AB', E.repeat(14) + 'AB'],
    ['a pair is not split at the limit', 'a' + E.repeat(16), 'a' + E.repeat(15)],
    ['forbidden characters', 'a:b\\c/d?e*f[g]', 'a_b_c_d_e_f(g)'],
    ['a leading apostrophe', "'Q1", '_Q1'],
    ['a trailing apostrophe', "Q1'", 'Q1_'],
    ['an apostrophe inside', "Q1's", "Q1's"],
    ['an apostrophe the cut leaves at the end', 'a'.repeat(30) + "'b", 'a'.repeat(30) + '_'],
    ['History', 'History', 'History_'],
    ['history in any case', 'HISTORY', 'HISTORY_'],
    ['History inside a name', 'History 2026', 'History 2026'],
    ['empty', '', 'Sheet'],
  ])('%s', (_label, name, expected) => {
    const s = sanitizeSheetName(name);
    expect(s).toBe(expected);
    expect(s.length).toBeLessThanOrEqual(31);
    // No half of a surrogate pair is left.
    expect(s).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
  });
});

async function run(names: string[]) {
  const template = new ExcelJS.Workbook();
  const sheet = template.addWorksheet('{{ Name }}');
  sheet.getCell('A1').value = '{{ [Name] }}';
  sheet.getCell('B1').value = '{{ [Amount] }}';
  const buffer = (await template.xlsx.writeBuffer()) as ArrayBuffer;
  const source = {
    version: 'xl3-source-json/0.1' as const,
    sources: {
      default: { headers: ['Name', 'Amount'], rows: names.map((n, i) => [n, i + 1]) },
    },
  };
  const preview = await previewJson(buffer, source);
  const [file] = await convertJson(buffer, source);
  const output = new ExcelJS.Workbook();
  await output.xlsx.load(file!.data.buffer as ArrayBuffer);
  return {
    planned: preview.files[0]!.sheets.map((s) => s.name),
    written: output.worksheets.map((s) => s.name),
  };
}

describe('#157 preview and conversion name the same sheets', () => {
  it('cuts 16 emoji before the 16th instead of through it', async () => {
    const out = await run([E.repeat(16)]);
    expect(out.planned).toEqual([E.repeat(15)]);
    expect(out.written).toEqual(out.planned);
    expect(out.written[0]).not.toContain('\uFFFD');
  });

  it('two names that meet at the limit collide in the plan, not in the writer', async () => {
    // Both are 32 units; cut to 31 they are the same name, so the planner
    // keeps the first, as it does for long ASCII names (ADR-0021).
    const out = await run([E.repeat(15) + 'AB', E.repeat(15) + 'AC']);
    expect(out.planned).toEqual([E.repeat(15) + 'A']);
    expect(out.written).toEqual(out.planned);
  });

  it('long ASCII names behave as before', async () => {
    const out = await run(['x'.repeat(31) + '1', 'x'.repeat(31) + '2', 'short']);
    expect(out.planned).toEqual(['x'.repeat(31), 'short']);
    expect(out.written).toEqual(out.planned);
  });

  it('names under the limit are untouched', async () => {
    const out = await run([E.repeat(14) + 'AB', E.repeat(14) + 'AC']);
    expect(out.planned).toEqual([E.repeat(14) + 'AB', E.repeat(14) + 'AC']);
    expect(out.written).toEqual(out.planned);
  });

  it('apostrophes at the ends and History do not stop the writer', async () => {
    const out = await run(["'Q1'", 'History', "Q1's"]);
    expect(out.planned).toEqual(['_Q1_', 'History_', "Q1's"]);
    expect(out.written).toEqual(out.planned);
  });
});
