import ExcelJS from 'exceljs';
import { describe, expect, it } from 'vitest';
import {
  analyze,
  convert,
  convertJson,
  previewJson,
  readConfigSheet,
  readTemplateInputs,
  validateSourceJson,
  writeConfigSheet,
} from '../index.js';
import type { ConvertOptions, TemplateMeta, Xl3SourceJson } from '../types.js';

const meta: TemplateMeta = {
  name: 'Compatibility',
  description: '',
  source_sheet: 'Raw',
  output_file_pattern: 'out.xlsx',
  match_pattern: '*',
};
const source: Xl3SourceJson = {
  version: 'xl3-source-json/0.1',
  sources: {
    default: {
      headers: ['Item', 'Amount'],
      rows: [
        ['A', 10],
        ['B', 20],
        ['C', 30],
      ],
    },
  },
};

function template(configValue?: string): ExcelJS.Workbook {
  const workbook = new ExcelJS.Workbook();
  writeConfigSheet(workbook, meta);
  if (configValue !== undefined) {
    workbook.getWorksheet('__config__')!.addRow(['formula_mode', configValue]);
  }
  workbook.addWorksheet('Report').addRows([
    ['Item', 'Amount', 'Double'],
    ['{{ [Item] }}', '{{ [Amount] }}', { formula: 'B2*2', result: 999 }],
    ['Total', { formula: 'SUM(B2:B2)', result: 999 }],
  ]);
  return workbook;
}

async function bytes(workbook: ExcelJS.Workbook): Promise<ArrayBuffer> {
  return (await workbook.xlsx.writeBuffer()) as ArrayBuffer;
}

async function render(workbook: ExcelJS.Workbook, options: ConvertOptions = {}) {
  const [file] = await convertJson(await bytes(workbook), source, { ...options, engine: 'js' });
  const output = new ExcelJS.Workbook();
  await output.xlsx.load(file!.data as unknown as ExcelJS.Buffer);
  return output;
}

function expectFormulas(output: ExcelJS.Workbook, adjusted: boolean): void {
  const sheet = output.getWorksheet('Report')!;
  for (const row of [2, 3, 4]) {
    expect(sheet.getCell(`C${row}`).value).toEqual(
      adjusted ? { formula: `B${row}*2` } : { formula: 'B2*2', result: 999 },
    );
  }
  expect(sheet.getCell('B5').value).toEqual(
    adjusted ? { formula: 'SUM(B2:B4)' } : { formula: 'SUM(B2:B2)', result: 999 },
  );
}

describe('formula mode preserves the existing config and input namespaces', () => {
  it.each(['quarterly', 'adjust', 'preserve', ''])(
    'keeps the config value %j as author data without adjusting formulas',
    async (value) => {
      const workbook = template(value);
      workbook.getWorksheet('Report')!.getCell('E1').value =
        '{{ "[" & __config__[formula_mode] & "]" }}';
      expect(readConfigSheet(workbook).configVars).toEqual({ formula_mode: value });
      expect(readConfigSheet(workbook).meta.formula_mode).toBeUndefined();
      const parsed = await analyze(await bytes(workbook));
      expect(parsed.configVars).toEqual({ formula_mode: value });
      const output = await render(workbook);
      expect(output.getWorksheet('Report')!.getCell('E1').value).toBe(`[${value}]`);
      expectFormulas(output, false);
    },
  );

  it('also preserves legacy config=adjust with an XLSX source', async () => {
    const input = new ExcelJS.Workbook();
    input
      .addWorksheet('Raw')
      .addRows([source.sources.default!.headers, ...source.sources.default!.rows]);
    const [file] = await convert(await bytes(template('adjust')), await bytes(input), {
      engine: 'js',
    });
    const output = new ExcelJS.Workbook();
    await output.xlsx.load(file!.data as unknown as ExcelJS.Buffer);
    expectFormulas(output, false);
  });

  it.each([false, true])(
    'allows an input named formula_mode and its runtime override (render settings: %s)',
    async (renderSettings) => {
      const workbook = template();
      if (renderSettings) workbook.addWorksheet('__render__').addRow(['formula_mode', 'adjust']);
      workbook.addWorksheet('__inputs__').addRows([
        ['name', 'type', 'default'],
        ['formula_mode', 'text', 'quarterly'],
      ]);
      workbook.getWorksheet('Report')!.getCell('E1').value = '{{ __inputs__[formula_mode] }}';
      expect(await readTemplateInputs(await bytes(workbook), { engine: 'js' })).toMatchObject([
        { name: 'formula_mode', default: 'quarterly' },
      ]);
      const defaultOutput = await render(workbook);
      expect(defaultOutput.getWorksheet('Report')!.getCell('E1').value).toBe('quarterly');
      expectFormulas(defaultOutput, renderSettings);
      const overridden = await render(workbook, { inputs: { formula_mode: 'adjust' } });
      expect(overridden.getWorksheet('Report')!.getCell('E1').value).toBe('adjust');
      expectFormulas(overridden, renderSettings);
    },
  );

  it.each(['quarterly', ''])(
    'retains the existing input/config collision for a declared config value %j',
    async (value) => {
      const workbook = template(value);
      workbook.addWorksheet('__render__').addRow(['formula_mode', 'adjust']);
      workbook.addWorksheet('__inputs__').addRows([
        ['name', 'type', 'default'],
        ['formula_mode', 'text', 'monthly'],
      ]);
      await expect(analyze(await bytes(workbook))).rejects.toMatchObject({
        code: 'xl3/inputs/conflict-config',
      });
    },
  );

  it.each([
    ['quarterly', 'adjust', true],
    ['adjust', 'preserve', false],
    ['adjust', '', false],
  ] as const)(
    'keeps config=%j separate from render=%j',
    async (configValue, renderValue, adjusted) => {
      const workbook = template(configValue);
      const settings = workbook.addWorksheet('__render__');
      if (renderValue) settings.addRow(['formula_mode', renderValue]);
      workbook.getWorksheet('Report')!.getCell('E1').value = '{{ __config__[formula_mode] }}';
      const plan = await previewJson(await bytes(workbook), source);
      expect(plan.files[0]!.sheets.map((sheet) => sheet.name)).toEqual(['Report']);
      const output = await render(workbook);
      expect(output.worksheets.map((sheet) => sheet.name)).toEqual(['Report']);
      expect(output.getWorksheet('Report')!.getCell('E1').value).toBe(configValue);
      expectFormulas(output, adjusted);
    },
  );

  it.each([
    ['formula_mode', '', 'xl3/formula/invalid-mode'],
    ['formula_mod', 'adjust', 'xl3/render/unknown-option'],
  ])('rejects the explicit render option %s=%j', async (key, value, code) => {
    const workbook = template();
    workbook.addWorksheet('__render__').addRow([key, value]);
    await expect(analyze(await bytes(workbook))).rejects.toMatchObject({ code });
  });

  it('does not enable unsupported-reference validation through an author config value', async () => {
    const workbook = template('adjust');
    workbook.addWorksheet('Other').getCell('B2').value = 7;
    workbook.getWorksheet('Report')!.getCell('C2').value = { formula: 'Other!B2', result: 7 };
    const legacy = await bytes(workbook);
    await expect(analyze(legacy)).resolves.toBeDefined();
    await expect(previewJson(legacy, source)).resolves.toBeDefined();
    await expect(validateSourceJson(legacy, source)).resolves.toMatchObject({ ok: true });
    const output = await render(workbook);
    expect(output.getWorksheet('Report')!.getCell('C4').value).toEqual({
      formula: 'Other!B2',
      result: 7,
    });
    workbook.addWorksheet('__render__').addRow(['formula_mode', 'adjust']);
    const optedIn = await bytes(workbook);
    for (const operation of [
      () => analyze(optedIn),
      () => previewJson(optedIn, source),
      () => validateSourceJson(optedIn, source),
      () => convertJson(optedIn, source, { engine: 'js' }),
    ]) {
      await expect(operation()).rejects.toMatchObject({
        code: 'xl3/formula/unsupported-reference',
      });
    }
  });

  it('keeps the mixed-case __Render__ name as ordinary output content', async () => {
    const workbook = template();
    workbook.addWorksheet('__Render__').addRow(['formula_mode', 'adjust']);
    const plan = await previewJson(await bytes(workbook), source);
    expect(plan.files[0]!.sheets.map((sheet) => sheet.name)).toEqual(['Report', '__Render__']);
    const output = await render(workbook);
    expect(output.getWorksheet('__Render__')!.getCell('B1').value).toBe('adjust');
    expectFormulas(output, false);
  });

  it.each(['cell', 'input default'])(
    'rejects declaration-only render settings as an expression dictionary in a %s',
    async (location) => {
      const workbook = template();
      workbook.addWorksheet('__render__').addRow(['formula_mode', 'adjust']);
      if (location === 'cell') {
        workbook.getWorksheet('Report')!.getCell('E1').value = '{{ __render__[formula_mode] }}';
      } else {
        workbook.addWorksheet('__inputs__').addRows([
          ['name', 'type', 'default'],
          ['label', 'text', '{{ __render__[formula_mode] }}'],
        ]);
      }
      await expect(render(workbook)).rejects.toMatchObject({ code: 'xl3/eval/unsupported-syntax' });
    },
  );

  it('writes an explicit mode to hidden render settings and leaves them alone when omitted', () => {
    const workbook = new ExcelJS.Workbook();
    writeConfigSheet(workbook, { ...meta, formula_mode: 'adjust' });
    const settings = workbook.getWorksheet('__render__')!;
    expect(settings.state).toBe('hidden');
    expect(settings.getCell('A1').value).toBe('formula_mode');
    expect(settings.getCell('B1').value).toBe('adjust');
    expect(readConfigSheet(workbook).configVars).not.toHaveProperty('formula_mode');
    // A metadata-only rewrite must preserve even author formatting and visibility.
    settings.getCell('B1').font = { bold: true };
    settings.state = 'veryHidden';
    writeConfigSheet(workbook, { ...meta, name: 'Renamed' });
    expect(workbook.getWorksheet('__render__')).toBe(settings);
    expect(settings.state).toBe('veryHidden');
    expect(settings.getCell('B1').value).toBe('adjust');
    expect(settings.getCell('B1').font.bold).toBe(true);
  });
});
