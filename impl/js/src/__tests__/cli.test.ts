import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, describe, expect, it } from 'vitest';
import ExcelJS from 'exceljs';
import { canonicalizeXlsx } from '../conformance-runner.js';

const run = promisify(execFile);

const PKG_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const REPO_ROOT = resolve(fileURLToPath(new URL('../../../..', import.meta.url)));

// End-to-end tests for the `xl3` bin — the path a non-JS host takes.
// They spawn the built CLI rather than importing it, because the things
// worth testing here are exactly the things an in-process import would
// bypass: argv parsing, stdin, files landing on disk, and exit codes.
//
// Skipped (not failed) when dist/ is absent, matching iife-bundle.test.ts:
// `npm test` without a prior build shouldn't block a dev. CI builds first.

const CLI = resolve(PKG_ROOT, 'dist/bin/xl3.js');
const FIXTURE = resolve(REPO_ROOT, 'conformance/fixtures/001-bracket-substitution');
const TEMPLATE = join(FIXTURE, 'template.xlsx');
const DATA_XLSX = join(FIXTURE, 'data.xlsx');

// 066 declares a required `region` input that reaches the output
// filename pattern (ADR-0010), which makes input plumbing observable.
const INPUTS_FIXTURE = resolve(REPO_ROOT, 'conformance/fixtures/066-input-text-host-supplied');
const INPUTS_TEMPLATE = join(INPUTS_FIXTURE, 'template.xlsx');
const INPUTS_DATA = join(INPUTS_FIXTURE, 'data.xlsx');

// The same two rows `data.xlsx` holds, as the wire format. Parity
// between these two spellings of one dataset is the CLI's core promise.
const EQUIVALENT_JSON = JSON.stringify({
  version: 'xl3-source-json/0.1',
  sources: { default: { headers: ['Customer'], rows: [['Acme'], ['Beta']] } },
});

const describeCli = existsSync(CLI) ? describe : describe.skip;

// #127: the skip above is for a dev running `npm test` before a build. A
// publish must not pass on it — `prepublishOnly` builds first and sets
// XL3_REQUIRE_BUILD, which turns a missing artifact into a failure here.
describe.runIf(process.env.XL3_REQUIRE_BUILD === '1')('publish gate: CLI artifact', () => {
  it('dist/bin/xl3.js is built', () => {
    expect(existsSync(CLI), `${CLI} is missing; the CLI tests would be skipped`).toBe(true);
  });
});

const tempDirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'xl3-cli-'));
  tempDirs.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function toArrayBuffer(buf: Buffer): ArrayBuffer {
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
}

/** execFile that resolves on non-zero exit instead of throwing. */
async function cli(
  args: string[],
  stdin?: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const child = run('node', [CLI, ...args], { encoding: 'utf8' });
    if (stdin !== undefined) {
      child.child.stdin?.end(stdin);
    }
    const { stdout, stderr } = await child;
    return { code: 0, stdout, stderr };
  } catch (e) {
    const err = e as { code?: number; stdout?: string; stderr?: string };
    return { code: err.code ?? 1, stdout: err.stdout ?? '', stderr: err.stderr ?? '' };
  }
}

describeCli('xl3 CLI', () => {
  it('renders from an .xlsx source', async () => {
    const out = tempDir();
    const { code } = await cli([
      'render',
      TEMPLATE,
      `--data=${DATA_XLSX}`,
      `--out=${out}`,
      '--quiet',
    ]);
    expect(code).toBe(0);
    const bytes = readFileSync(join(out, 'output.xlsx'));
    // PK zip magic — a real workbook, not an error page or empty file.
    expect(bytes.subarray(0, 2).toString('latin1')).toBe('PK');
  });

  it('renders from JSON on stdin', async () => {
    const out = tempDir();
    const { code, stdout } = await cli(
      ['render', TEMPLATE, '--data=-', `--out=${out}`, '--json'],
      EQUIVALENT_JSON,
    );
    expect(code).toBe(0);
    const report = JSON.parse(stdout);
    expect(report.count).toBe(1);
    expect(report.files).toHaveLength(1);
    expect(existsSync(join(out, 'output.xlsx'))).toBe(true);
  });

  it('produces identical output from .xlsx and equivalent JSON', async () => {
    // ADR-0075's central claim, asserted through the CLI because that is
    // where a Java or Python host relies on it: moving off a temporary
    // data.xlsx must not change the workbook.
    //
    // Compared canonically, not byte-for-byte. Two runs of the *same*
    // inputs already differ in raw bytes — every zip entry header carries
    // a last-modified time, so the output shifts whenever a render
    // crosses a DOS-timestamp tick. That is why Stage 2 conformance
    // compares canonicalized parts (ADR-0006), and it is the same
    // comparison that belongs here. Asserting raw bytes makes this test
    // fail a few times in ten for a reason that has nothing to do with
    // the source format.
    const fromXlsx = tempDir();
    const fromJson = tempDir();
    await cli(['render', TEMPLATE, `--data=${DATA_XLSX}`, `--out=${fromXlsx}`, '--quiet']);
    await cli(['render', TEMPLATE, '--data=-', `--out=${fromJson}`, '--quiet'], EQUIVALENT_JSON);

    const [xlsxParts, jsonParts] = await Promise.all([
      canonicalizeXlsx(toArrayBuffer(readFileSync(join(fromXlsx, 'output.xlsx')))),
      canonicalizeXlsx(toArrayBuffer(readFileSync(join(fromJson, 'output.xlsx')))),
    ]);

    expect([...jsonParts.keys()].sort()).toEqual([...xlsxParts.keys()].sort());
    for (const [part, xml] of xlsxParts) {
      expect(jsonParts.get(part), `part ${part} differs`).toBe(xml);
    }
  });

  it('writes a zip when asked', async () => {
    const out = tempDir();
    const zip = join(out, 'bundle.zip');
    const { code } = await cli([
      'render',
      TEMPLATE,
      `--data=${DATA_XLSX}`,
      `--zip=${zip}`,
      '--quiet',
    ]);
    expect(code).toBe(0);
    expect(readFileSync(zip).subarray(0, 2).toString('latin1')).toBe('PK');
  });

  it('previews without writing anything', async () => {
    const out = tempDir();
    const { code, stdout } = await cli([
      'preview',
      TEMPLATE,
      `--data=${DATA_XLSX}`,
      `--out=${out}`,
    ]);
    expect(code).toBe(0);
    const result = JSON.parse(stdout);
    expect(result.files[0].filename).toBe('output.xlsx');
    expect(result.sources[0].headers).toEqual(['Customer']);
    expect(existsSync(join(out, 'output.xlsx'))).toBe(false);
  });

  it('validates a compatible .xlsx source without rendering', async () => {
    const out = tempDir();
    const { code, stderr } = await cli([
      'validate',
      TEMPLATE,
      `--data=${DATA_XLSX}`,
      `--out=${out}`,
    ]);
    expect(code).toBe(0);
    expect(stderr).toContain('validation passed');
    expect(existsSync(join(out, 'output.xlsx'))).toBe(false);
  });

  it('emits the validation contract as JSON', async () => {
    const { code, stdout } = await cli(
      ['validate', TEMPLATE, '--data=-', '--depth=full', '--json'],
      EQUIVALENT_JSON,
    );
    expect(code).toBe(0);
    const report = JSON.parse(stdout);
    expect(report.ok).toBe(true);
    expect(report.contract.sources).toEqual([
      {
        name: 'default',
        sheet: 'default',
        headerRow: 1,
        requiredColumns: ['Customer'],
        optionalColumns: [],
      },
    ]);
    expect(report.diagnostics).toEqual([]);
  });

  it('makes --depth=full reject a malformed JSON row', async () => {
    const malformed = JSON.stringify({
      version: 'xl3-source-json/0.1',
      sources: { default: { headers: ['Customer'], rows: [['Acme', 'extra']] } },
    });
    const { code, stdout } = await cli(
      ['validate', TEMPLATE, '--data=-', '--depth=full', '--json'],
      malformed,
    );

    expect(code).toBe(1);
    const report = JSON.parse(stdout);
    expect(report.diagnostics).toEqual([
      expect.objectContaining({
        code: 'xl3/source-json/invalid',
        location: 'row:0',
        detail: expect.stringContaining('2 value(s) but there are 1 headers'),
      }),
    ]);
  });

  it('returns exit 1 and all diagnostics for an incompatible source', async () => {
    const incompatible = JSON.stringify({
      version: 'xl3-source-json/0.1',
      sources: { default: { headers: ['Wrong'], rows: [] } },
    });
    const { code, stdout } = await cli(['validate', TEMPLATE, '--data=-', '--json'], incompatible);
    expect(code).toBe(1);
    const report = JSON.parse(stdout);
    expect(report.ok).toBe(false);
    expect(report.diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'xl3/source/unknown-column',
          severity: 'error',
          column: 'Customer',
        }),
      ]),
    );
  });

  it('lists template inputs as JSON', async () => {
    const { code, stdout } = await cli(['inputs', TEMPLATE]);
    expect(code).toBe(0);
    expect(JSON.parse(stdout)).toEqual([]);
  });

  it('reports an xl3 error code and exits 1', async () => {
    const out = tempDir();
    const { code, stderr } = await cli(
      ['render', TEMPLATE, '--data=-', `--out=${out}`, '--json'],
      '{"version":"nope"}',
    );
    expect(code).toBe(1);
    // The stable `code` is what a host dispatches on (ADR-0015).
    expect(JSON.parse(stderr).error.code).toBe('xl3/source-json/invalid');
  });

  // #123 — two outputs whose names differ only by letter case are one
  // file on a case-insensitive filesystem (macOS, Windows defaults). The
  // second write used to replace the first while the report said 2 files.
  describe('output names that differ only by case', () => {
    /** Whether `dir` treats the two names as one file. */
    function sameFileIn(dir: string, a: string, b: string): boolean {
      writeFileSync(join(dir, a), '');
      const same = existsSync(join(dir, b));
      rmSync(join(dir, a));
      return same;
    }

    async function renderByName(names: string[], dir: string) {
      const template = new ExcelJS.Workbook();
      template.addWorksheet('__config__').addRow(['output_file_pattern', '{{Name}}.xlsx']);
      template.addWorksheet('Report').getCell('A1').value = '{{ [Value] }}';
      const templatePath = join(dir, 'template.xlsx');
      writeFileSync(templatePath, Buffer.from(await template.xlsx.writeBuffer()));
      const source = JSON.stringify({
        version: 'xl3-source-json/0.1',
        sources: { default: { headers: ['Name', 'Value'], rows: names.map((n, i) => [n, i + 1]) } },
      });
      const out = join(dir, 'out');
      const result = await cli(
        ['render', templatePath, '--data=-', `--out=${out}`, '--json'],
        source,
      );
      const written = existsSync(out) ? readdirSync(out).sort() : [];
      return { ...result, out, written };
    }

    async function cellA1(path: string): Promise<unknown> {
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load(toArrayBuffer(readFileSync(path)));
      return wb.getWorksheet('Report')!.getCell('A1').value;
    }

    // Pairs a filesystem may fold: letter case, case folding that changes
    // length (ß / SS), and Unicode normalization (composed vs decomposed
    // Hangul). Each is checked against what THIS filesystem does.
    it.each([
      ['Report', 'report'],
      ['Straße', 'STRASSE'],
      ['한글'.normalize('NFC'), '한글'.normalize('NFD')],
    ])('never reports more files than it kept: %j / %j', async (first, second) => {
      const dir = tempDir();
      const collide = sameFileIn(dir, `${first}.xlsx`, `${second}.xlsx`);
      const r = await renderByName([first, second], dir);

      if (collide) {
        // Refused before anything is written: no partial output.
        expect(r.code).toBe(1);
        const error = JSON.parse(r.stderr).error;
        expect(error.code).toBe('xl3/filename/collision');
        expect(error.message).toContain(`${first}.xlsx`);
        expect(error.message).toContain(`${second}.xlsx`);
        expect(r.stdout).toBe('');
        expect(r.written).toEqual([]);
      } else {
        // Two distinct files on this filesystem: both kept.
        expect(r.code).toBe(0);
        expect(JSON.parse(r.stdout).count).toBe(2);
        expect(r.written).toHaveLength(2);
        expect(await cellA1(join(r.out, `${first}.xlsx`))).toBe(1);
        expect(await cellA1(join(r.out, `${second}.xlsx`))).toBe(2);
      }
    });

    it('writes names that differ by more than case', async () => {
      const r = await renderByName(['Report', 'Reports'], tempDir());
      expect(r.code).toBe(0);
      expect(JSON.parse(r.stdout).count).toBe(2);
      expect(r.written).toEqual(['Report.xlsx', 'Reports.xlsx']);
      expect(await cellA1(join(r.out, 'Report.xlsx'))).toBe(1);
      expect(await cellA1(join(r.out, 'Reports.xlsx'))).toBe(2);
    });

    it('leaves no scratch folder in the output directory', async () => {
      const ok = await renderByName(['Report', 'Reports'], tempDir());
      expect(ok.written).toEqual(['Report.xlsx', 'Reports.xlsx']);
      const refused = await renderByName(['Report', 'report'], tempDir());
      expect(refused.written.filter((name) => name.startsWith('.'))).toEqual([]);
    });
  });

  it('prints the package version on --version and exits 0', async () => {
    // xl3#103 made `VERSION` the single source for this; before that the
    // CLI read package.json off disk relative to dist/bin/, which the
    // library path could not do at all (no package.json in a browser).
    const pkg = JSON.parse(readFileSync(join(PKG_ROOT, 'package.json'), 'utf8')) as {
      version: string;
    };
    const { code, stdout } = await cli(['--version']);
    expect(code).toBe(0);
    expect(stdout.trim()).toBe(pkg.version);
  });

  it('exits 2 on a usage error, distinct from a conversion failure', async () => {
    const { code, stderr } = await cli(['render', TEMPLATE]);
    expect(code).toBe(2);
    expect(stderr).toContain('missing --data');
  });

  it('rejects an unknown validation depth as a usage error', async () => {
    const { code, stderr } = await cli([
      'validate',
      TEMPLATE,
      `--data=${DATA_XLSX}`,
      '--depth=rows',
    ]);
    expect(code).toBe(2);
    expect(stderr).toContain('--depth expects schema|full');
  });

  it('does not silently accept --depth on rendering commands', async () => {
    const { code, stderr } = await cli([
      'preview',
      TEMPLATE,
      `--data=${DATA_XLSX}`,
      '--depth=full',
    ]);
    expect(code).toBe(2);
    expect(stderr).toContain('--depth applies to `validate` only');
  });

  it('passes --input through to the template', async () => {
    // 066's `region` input reaches the output filename pattern, so the
    // rendered name is proof the value arrived — not just that the run
    // exited 0.
    const { code, stdout } = await cli([
      'preview',
      INPUTS_TEMPLATE,
      `--data=${INPUTS_DATA}`,
      '--input=region=Busan',
    ]);
    expect(code).toBe(0);
    expect(JSON.parse(stdout).files[0].filename).toBe('Busan_report.xlsx');
  });

  it('lets --input override the same key from --inputs', async () => {
    const dir = tempDir();
    const inputsFile = join(dir, 'inputs.json');
    writeFileSync(inputsFile, JSON.stringify({ region: 'Seoul' }));

    const { code, stdout } = await cli([
      'preview',
      INPUTS_TEMPLATE,
      `--data=${INPUTS_DATA}`,
      `--inputs=${inputsFile}`,
      '--input=region=Busan',
    ]);
    expect(code).toBe(0);
    expect(JSON.parse(stdout).files[0].filename).toBe('Busan_report.xlsx');
  });

  // #126 — a host value for an input named `__proto__` used to be assigned
  // into a plain object, which dropped it before the engine saw it.
  it.each(['region', '__proto__'])('passes a host value for an input named %s', async (name) => {
    const dir = tempDir();
    const template = new ExcelJS.Workbook();
    template
      .addWorksheet('__config__')
      .addRow(['output_file_pattern', `{{ __inputs__[${name}] }}.xlsx`]);
    template.addWorksheet('__inputs__').addRows([
      ['name', 'type'],
      [name, 'text'],
    ]);
    template.addWorksheet('Report').getCell('A1').value = '{{ [Value] }}';
    const templatePath = join(dir, 'template.xlsx');
    writeFileSync(templatePath, Buffer.from(await template.xlsx.writeBuffer()));
    const inputsFile = join(dir, 'inputs.json');
    writeFileSync(inputsFile, `{"${name}":"from-file"}`);
    const source = JSON.stringify({
      version: 'xl3-source-json/0.1',
      sources: { default: { headers: ['Value'], rows: [[1]] } },
    });
    const filename = async (...flags: string[]) => {
      const r = await cli(['preview', templatePath, '--data=-', ...flags], source);
      return r.code === 0 ? JSON.parse(r.stdout).files[0].filename : r.stderr;
    };

    expect(await filename(`--input=${name}=from-flag`)).toBe('from-flag.xlsx');
    expect(await filename(`--inputs=${inputsFile}`)).toBe('from-file.xlsx');
    expect(await filename(`--inputs=${inputsFile}`, `--input=${name}=from-flag`)).toBe(
      'from-flag.xlsx',
    );
  });

  it('surfaces a missing required input as its error code', async () => {
    const { code, stderr } = await cli([
      'preview',
      INPUTS_TEMPLATE,
      `--data=${INPUTS_DATA}`,
      '--json',
    ]);
    expect(code).toBe(1);
    expect(JSON.parse(stderr).error.code).toBe('xl3/inputs/missing-required');
  });
});
