import ExcelJS from 'exceljs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { convert, getEngineInfo, preview, readTemplateInputs } from '../index.js';
import {
  isWasmCompatible,
  tryLoadWasmEngine,
  wasmConvert,
  wasmPreview,
  wasmReadTemplateInputs,
  WASM_COMPATIBILITY_PROFILE,
} from '../wasm-bridge.js';

vi.mock('../wasm-bridge.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../wasm-bridge.js')>()),
  tryLoadWasmEngine: vi.fn(),
  wasmConvert: vi.fn(),
  wasmPreview: vi.fn(),
  wasmReadTemplateInputs: vi.fn(),
}));

function legacyEngine() {
  return { convert: vi.fn(), preview: vi.fn(), readTemplateInputs: vi.fn() };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(tryLoadWasmEngine).mockResolvedValue(legacyEngine());
});

async function buffers(threshold: number) {
  const template = new ExcelJS.Workbook();
  template.addWorksheet('__config__').addRow(['source_sheet', 'Data']);
  template
    .addWorksheet('Report')
    .addRows([
      [`{{ @filter [Amount] > ${threshold} }}`],
      ['{{ [Customer] }}', '{{ [Amount] }}'],
      ['Total', '{{ SUM([Amount]) }}'],
    ]);
  const source = new ExcelJS.Workbook();
  source.addWorksheet('Data').addRows([
    ['Customer', 'Amount'],
    ['A', 100],
    ['B', 200],
  ]);
  return [await template.xlsx.writeBuffer(), await source.xlsx.writeBuffer()] as ArrayBuffer[];
}

async function values(files: Awaited<ReturnType<typeof convert>>) {
  return Promise.all(
    files.map(async (file) => {
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load(file.data as unknown as ExcelJS.Buffer);
      return {
        filename: file.filename,
        sheets: wb.worksheets.map((ws) => ({ name: ws.name, rows: ws.getSheetValues() })),
      };
    }),
  );
}

describe('#149 backend compatibility admission', () => {
  it.each([0, 150, 1000])(
    'auto preserves JS rows and totals for filter > %s',
    async (threshold) => {
      const [template, source] = await buffers(threshold);
      const js = await convert(template!, source!, { engine: 'js' });
      const auto = await convert(template!, source!);
      expect(await values(auto)).toEqual(await values(js));
      expect(wasmConvert).not.toHaveBeenCalled();
      if (threshold === 150) {
        const wb = new ExcelJS.Workbook();
        await wb.xlsx.load(auto[0]!.data as unknown as ExcelJS.Buffer);
        expect(wb.getWorksheet('Report')!.getCell('B2').value).toBe(200);
      }
    },
  );

  it('rejects explicit unversioned engines before invoking any backend operation', async () => {
    const [template, source] = await buffers(150);
    await expect(convert(template!, source!, { engine: 'wasm' })).rejects.toThrow(
      /compatibility profile/,
    );
    await expect(preview(template!, source!, { engine: 'wasm' })).rejects.toThrow(
      /compatibility profile/,
    );
    await expect(readTemplateInputs(template!, { engine: 'wasm' })).rejects.toThrow(
      /compatibility profile/,
    );
    expect(wasmConvert).not.toHaveBeenCalled();
    expect(wasmPreview).not.toHaveBeenCalled();
    expect(wasmReadTemplateInputs).not.toHaveBeenCalled();
    expect(await getEngineInfo()).toMatchObject({ backend: 'js' });
  });

  it.each(['old-profile', '', 'xl3-source-output/2'])(
    'does not accept a different profile %j',
    (profile) => {
      expect(isWasmCompatible({ ...legacyEngine(), xl3Compatibility: () => profile })).toBe(false);
    },
  );

  it('treats a failing profile query as incompatible', () => {
    expect(
      isWasmCompatible({
        ...legacyEngine(),
        xl3Compatibility: () => {
          throw new Error('old');
        },
      }),
    ).toBe(false);
  });

  it('requires the declared profile and complete callable surface', () => {
    const compatible = { ...legacyEngine(), xl3Compatibility: () => WASM_COMPATIBILITY_PROFILE };
    expect(isWasmCompatible(compatible)).toBe(true);
    expect(
      isWasmCompatible({ ...compatible, convert: undefined } as unknown as typeof compatible),
    ).toBe(false);
  });

  it('keeps a versioned compatible engine eligible', async () => {
    vi.mocked(tryLoadWasmEngine).mockResolvedValue({
      ...legacyEngine(),
      xl3Compatibility: () => WASM_COMPATIBILITY_PROFILE,
    });
    vi.mocked(wasmConvert).mockReturnValue([]);
    const [template, source] = await buffers(150);
    await expect(convert(template!, source!)).resolves.toEqual([]);
    expect(wasmConvert).toHaveBeenCalledOnce();
    expect(await getEngineInfo()).toMatchObject({ backend: 'wasm' });
  });
});
