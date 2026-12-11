import ExcelJS from 'exceljs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { convert, preview, readTemplateInputs, writeConfigSheet } from '../index.js';
import {
  tryLoadWasmEngine,
  wasmConvert,
  wasmPreview,
  wasmReadTemplateInputs,
} from '../wasm-bridge.js';

vi.mock('../wasm-bridge.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../wasm-bridge.js')>()),
  tryLoadWasmEngine: vi.fn(),
  wasmConvert: vi.fn(),
  wasmPreview: vi.fn(),
  wasmReadTemplateInputs: vi.fn(),
}));

beforeEach(() => {
  vi.clearAllMocks();
  // Even a backend declaring the source/output profile must not receive
  // the JS-only reserved rendering settings sheet.
  vi.mocked(tryLoadWasmEngine).mockResolvedValue({
    convert: vi.fn(),
    preview: vi.fn(),
    readTemplateInputs: vi.fn(),
    xl3Compatibility: () => 'xl3-source-output/1',
  } as Awaited<ReturnType<typeof tryLoadWasmEngine>>);
  vi.mocked(wasmConvert).mockReturnValue([]);
  vi.mocked(wasmPreview).mockReturnValue({ files: [], sources: [] });
  vi.mocked(wasmReadTemplateInputs).mockReturnValue([]);
});

async function buffers(mode: '' | 'preserve' | 'adjust', legacyConfig = false) {
  const template = new ExcelJS.Workbook();
  writeConfigSheet(template, {
    name: '',
    description: '',
    source_sheet: 'Raw',
    output_file_pattern: 'out.xlsx',
    match_pattern: '*',
  });
  if (legacyConfig) {
    template.getWorksheet('__config__')!.addRow(['formula_mode', mode]);
  } else {
    const settings = template.addWorksheet('__render__');
    // Exercise sheet presence even when it has no options at all.
    if (mode) settings.addRow(['formula_mode', mode]);
  }
  template.addWorksheet('__inputs__').addRows([
    ['name', 'type', 'default'],
    ['title', 'text', 'Report'],
  ]);
  template.addWorksheet('Report').addRows([
    ['Amount', 'Double'],
    ['{{ [Amount] }}', { formula: 'A2*2' }],
  ]);
  const source = new ExcelJS.Workbook();
  source.addWorksheet('Raw').addRows([['Amount'], [10], [20]]);
  return [await template.xlsx.writeBuffer(), await source.xlsx.writeBuffer()] as [
    ArrayBuffer,
    ArrayBuffer,
  ];
}

describe('formula adjustment backend capability', () => {
  it.each(['', 'preserve', 'adjust'] as const)(
    'auto uses JS for render=%j even when an older WASM engine is installed',
    async (mode) => {
      const [template, source] = await buffers(mode);
      const output = await convert(template, source);
      const workbook = new ExcelJS.Workbook();
      await workbook.xlsx.load(output[0]!.data as unknown as ExcelJS.Buffer);
      expect(workbook.getWorksheet('Report')!.getCell('B3').formula).toBe(
        mode === 'adjust' ? 'A3*2' : 'A2*2',
      );
      expect(workbook.getWorksheet('__render__')).toBeUndefined();
      expect(await readTemplateInputs(template)).toMatchObject([
        { name: 'title', default: 'Report' },
      ]);
      expect(wasmConvert).not.toHaveBeenCalled();
      expect(wasmReadTemplateInputs).not.toHaveBeenCalled();
    },
  );

  it.each(['', 'preserve', 'adjust'] as const)(
    'explicit WASM rejects render=%j for conversion, preview and input discovery',
    async (mode) => {
      const [template, source] = await buffers(mode);
      await expect(convert(template, source, { engine: 'wasm' })).rejects.toThrow(
        'requires the JavaScript engine',
      );
      await expect(preview(template, source, { engine: 'wasm' })).rejects.toThrow(
        'requires the JavaScript engine',
      );
      await expect(readTemplateInputs(template, { engine: 'wasm' })).rejects.toThrow(
        'requires the JavaScript engine',
      );
      expect(wasmConvert).not.toHaveBeenCalled();
      expect(wasmPreview).not.toHaveBeenCalled();
      expect(wasmReadTemplateInputs).not.toHaveBeenCalled();
    },
  );

  it('keeps the WASM route available for the legacy config author value adjust', async () => {
    const [template, source] = await buffers('adjust', true);
    await expect(convert(template, source)).resolves.toEqual([]);
    await expect(convert(template, source, { engine: 'wasm' })).resolves.toEqual([]);
    await expect(preview(template, source, { engine: 'wasm' })).resolves.toMatchObject({
      files: [],
      sources: [],
    });
    await expect(readTemplateInputs(template)).resolves.toEqual([]);
    await expect(readTemplateInputs(template, { engine: 'wasm' })).resolves.toEqual([]);
    expect(wasmConvert).toHaveBeenCalledTimes(2);
    expect(wasmPreview).toHaveBeenCalledOnce();
    expect(wasmReadTemplateInputs).toHaveBeenCalledTimes(3);
  });
});
