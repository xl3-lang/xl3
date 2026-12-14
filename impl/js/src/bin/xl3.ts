#!/usr/bin/env node
// Server-side CLI. The reason this exists: a host in any language —
// Java, Python, Go, a shell script — can render an xl3 template without
// embedding a JS runtime in its own process and without first
// materializing its rows into a `data.xlsx`. It pipes
// `xl3-source-json/0.1` (ADR-0075) in on stdin and gets `.xlsx` files
// out.
//
// Flag style (`--name=value`, no space-separated form) matches
// `bin/conformance.ts` so the two CLIs behave the same way.
//
// Exit codes, so a calling process can branch without parsing text:
//   0  success
//   1  conversion/validation failed (an incompatible source, `xl3/...`
//      error, or an I/O failure)
//   2  usage error (bad flags, missing file)

import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { basename, isAbsolute, join, resolve } from 'node:path';
import {
  VERSION,
  convert,
  convertJson,
  packageZip,
  preview,
  previewJson,
  readTemplateInputs,
  validateSource,
  validateSourceJson,
} from '../index.js';
import { isXtlError, xtlError } from '../error-codes.js';
import type {
  ConvertOptions,
  OutputFile,
  ValidateOptions,
  ValidationDiagnostic,
  ValidationReport,
} from '../types.js';

type Command = 'render' | 'preview' | 'validate' | 'inputs';
type Engine = NonNullable<ConvertOptions['engine']>;
type ValidateDepth = NonNullable<ValidateOptions['depth']>;

interface Cli {
  command: Command;
  template: string;
  /** Path to the source, or `-` for JSON on stdin. Unused by `inputs`. */
  data?: string;
  out: string;
  zip?: string;
  inputs: Record<string, unknown>;
  engine: Engine;
  depth: ValidateDepth;
  json: boolean;
  quiet: boolean;
}

const USAGE = [
  'usage: xl3 render  <template.xlsx> --data=<source.json|source.xlsx|-> [options]',
  '       xl3 preview <template.xlsx> --data=<source.json|source.xlsx|-> [options]',
  '       xl3 validate <template.xlsx> --data=<source.json|source.xlsx|-> [options]',
  '       xl3 inputs  <template.xlsx>',
  '',
  'options:',
  '  --data=<path|->     Source data. `.json` is read as xl3-source-json/0.1,',
  '                      `.xlsx` as a data workbook, `-` as JSON on stdin.',
  '  --out=<dir>         Directory to write output files into (default: .).',
  '  --zip=<file>        Write one zip instead of loose files.',
  '  --input=<k=v>       Value for a template runtime input. Repeatable.',
  '  --inputs=<path|->   Same, as a JSON object. Merged under --input.',
  '  --engine=auto|wasm|js   Render engine (default: auto). JSON sources are',
  '                      JS-only; --engine=wasm with JSON input is an error.',
  '  --depth=schema|full Validation depth (default: schema). `full` also scans',
  '                      XLSX cells and JSON row shapes/tagged values.',
  '  --json              Emit a machine-readable result on stdout.',
  '  --quiet             Suppress the human summary on stderr.',
  '  --version           Print the package version.',
].join('\n');

function die(msg: string): never {
  console.error(`xl3: ${msg}`);
  console.error(USAGE);
  process.exit(2);
}

function parseArgs(argv: string[]): Cli {
  const args = argv.slice(2);
  if (args.length === 0 || args[0] === '--help' || args[0] === '-h') {
    console.error(USAGE);
    process.exit(args.length === 0 ? 2 : 0);
  }
  if (args[0] === '--version' || args[0] === '-v') {
    process.stdout.write(VERSION + '\n');
    process.exit(0);
  }

  const command = args[0];
  if (
    command !== 'render' &&
    command !== 'preview' &&
    command !== 'validate' &&
    command !== 'inputs'
  ) {
    die(`unknown command: ${command}`);
  }

  const cli: Cli = {
    command,
    template: '',
    out: '.',
    inputs: {},
    engine: 'auto',
    depth: 'schema',
    json: false,
    quiet: false,
  };
  const inputPairs: [string, string][] = [];
  let inputsFile: string | undefined;
  let depthSpecified = false;

  for (const arg of args.slice(1)) {
    if (!arg.startsWith('--')) {
      if (cli.template) die(`unexpected argument: ${arg}`);
      cli.template = arg;
      continue;
    }
    const eq = arg.indexOf('=');
    const name = eq < 0 ? arg.slice(2) : arg.slice(2, eq);
    const value = eq < 0 ? '' : arg.slice(eq + 1);
    switch (name) {
      case 'data':
        cli.data = value;
        break;
      case 'out':
        cli.out = value;
        break;
      case 'zip':
        cli.zip = value;
        break;
      case 'inputs':
        inputsFile = value;
        break;
      case 'input': {
        const sep = value.indexOf('=');
        if (sep <= 0) die(`--input expects name=value (got "${value}")`);
        inputPairs.push([value.slice(0, sep), value.slice(sep + 1)]);
        break;
      }
      case 'engine':
        if (value !== 'auto' && value !== 'wasm' && value !== 'js') {
          die(`--engine expects auto|wasm|js (got "${value}")`);
        }
        cli.engine = value;
        break;
      case 'depth':
        if (value !== 'schema' && value !== 'full') {
          die(`--depth expects schema|full (got "${value}")`);
        }
        cli.depth = value;
        depthSpecified = true;
        break;
      case 'json':
        cli.json = true;
        break;
      case 'quiet':
        cli.quiet = true;
        break;
      default:
        die(`unrecognized option: --${name}`);
    }
  }

  if (!cli.template) die('missing <template.xlsx>');
  if (cli.command !== 'inputs' && !cli.data) die('missing --data');
  if (cli.zip && cli.command !== 'render') die('--zip applies to `render` only');
  if (depthSpecified && cli.command !== 'validate') {
    die('--depth applies to `validate` only');
  }

  // Deferred so the JSON file is read once, after arg validation.
  (cli as Cli & { inputsFile?: string }).inputsFile = inputsFile;
  (cli as Cli & { inputPairs?: [string, string][] }).inputPairs = inputPairs;
  return cli;
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

function toArrayBuffer(buf: Buffer): ArrayBuffer {
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
}

async function resolveInputs(cli: Cli): Promise<Record<string, unknown>> {
  const withExtras = cli as Cli & { inputsFile?: string; inputPairs?: [string, string][] };
  // Collected as entries, not assigned into an object (#126): an input may
  // be named `__proto__`, and assigning that key would drop its value.
  const entries: [string, unknown][] = [];

  if (withExtras.inputsFile) {
    const raw =
      withExtras.inputsFile === '-'
        ? await readStdin()
        : await readFile(resolve(withExtras.inputsFile), 'utf8');
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (e) {
      die(`--inputs is not valid JSON: ${(e as Error).message}`);
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      die('--inputs must be a JSON object');
    }
    entries.push(...Object.entries(parsed));
  }

  // `--input=k=v` wins over the file, so a scripted run can override one
  // value without rewriting the JSON.
  entries.push(...(withExtras.inputPairs ?? []));
  return Object.fromEntries(entries);
}

/** True when the source should be read as `xl3-source-json/0.1`. */
function isJsonSource(data: string): boolean {
  return data === '-' || data.toLowerCase().endsWith('.json');
}

/**
 * Output filenames come from the template's `output_file_pattern` and are
 * already sanitized (ADR-0002). This is defense in depth for the one thing
 * the library never has to care about and a CLI does: those names become
 * real paths. A name that tries to escape `--out` is a hard stop, not a
 * silent `basename()` rewrite — quietly writing to a different file than
 * the template asked for is worse than refusing.
 */
function safeOutputName(filename: string): string {
  const unsafe =
    isAbsolute(filename) ||
    filename.includes('/') ||
    filename.includes('\\') ||
    filename.split(/[/\\]/).includes('..') ||
    basename(filename) !== filename;
  if (unsafe) {
    console.error(`xl3: refusing to write output filename outside --out: ${filename}`);
    process.exit(1);
  }
  return filename;
}

/**
 * The library guarantees distinct output filenames (ADR-0031), compared as
 * strings. A filesystem may be coarser. On the macOS and Windows defaults
 * `Report.xlsx` and `report.xlsx` are one file, as are the composed and
 * decomposed forms of `한글.xlsx`; the second write would replace the first
 * while the run still reported two files (#123).
 *
 * Which names collide is a property of the directory being written to —
 * case folding and Unicode normalization differ by filesystem — so the
 * directory is asked: each name is created, empty, in a scratch folder
 * inside it, and a name that already exists there is a collision.
 */
async function assertDistinctOnDisk(dir: string, names: string[]): Promise<void> {
  if (names.length < 2) return;
  const scratch = await mkdtemp(join(dir, '.xl3-names-'));
  try {
    for (const [i, name] of names.entries()) {
      try {
        await writeFile(join(scratch, name), '', { flag: 'wx' });
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
        const other = await sameFileAmong(scratch, names.slice(0, i), name);
        throw xtlError(
          'xl3/filename/collision',
          `Output filenames ${other ? `"${other}" and ` : ''}"${name}" name the same file in ${dir}: this filesystem does not distinguish them (letter case or Unicode form). Nothing was written. Make the group key values distinct upstream.`,
        );
      }
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

/** The earlier name that resolves to the same file as `name`, if it can be told. */
async function sameFileAmong(
  scratch: string,
  earlier: string[],
  name: string,
): Promise<string | undefined> {
  const { ino } = await stat(join(scratch, name));
  for (const candidate of earlier) {
    if ((await stat(join(scratch, candidate))).ino === ino) return candidate;
  }
  return undefined;
}

async function writeOutputs(files: OutputFile[], cli: Cli): Promise<string[]> {
  if (cli.zip) {
    const blob = await packageZip(files);
    const target = resolve(cli.zip);
    await writeFile(target, Buffer.from(await blob.arrayBuffer()));
    return [target];
  }
  const dir = resolve(cli.out);
  await mkdir(dir, { recursive: true });
  // Check every name before the first write, so a refused run leaves no
  // partial output behind.
  const names = files.map((f) => safeOutputName(f.filename));
  await assertDistinctOnDisk(dir, names);
  const written: string[] = [];
  for (const [i, f] of files.entries()) {
    const target = resolve(dir, names[i]!);
    await writeFile(target, Buffer.from(f.data));
    written.push(target);
  }
  return written;
}

function diagnosticContext(diagnostic: ValidationDiagnostic): string {
  const parts = [
    diagnostic.source ? `source=${diagnostic.source}` : undefined,
    diagnostic.sheet ? `sheet=${diagnostic.sheet}` : undefined,
    diagnostic.column ? `column=${diagnostic.column}` : undefined,
    diagnostic.location ? `location=${diagnostic.location}` : undefined,
  ].filter((part): part is string => part !== undefined);
  return parts.length > 0 ? ` (${parts.join(', ')})` : '';
}

function printValidationReport(report: ValidationReport): void {
  for (const diagnostic of report.diagnostics) {
    console.error(
      `xl3: ${diagnostic.severity}: ${diagnostic.code}${diagnosticContext(diagnostic)}: ${diagnostic.detail}`,
    );
  }

  const errors = report.diagnostics.filter((diagnostic) => diagnostic.severity === 'error').length;
  const warnings = report.diagnostics.length - errors;
  if (report.ok) {
    console.error(
      `xl3: validation passed (${report.contract.sources.length} source(s), ${warnings} warning(s))`,
    );
  } else {
    console.error(`xl3: validation failed (${errors} error(s), ${warnings} warning(s))`);
  }
}

async function main(): Promise<number> {
  const cli = parseArgs(process.argv);
  const templateBuffer = toArrayBuffer(await readFile(resolve(cli.template)));

  if (cli.command === 'inputs') {
    const specs = await readTemplateInputs(templateBuffer);
    process.stdout.write(JSON.stringify(specs, null, 2) + '\n');
    return 0;
  }

  const data = cli.data as string;

  if (cli.command === 'validate') {
    const report = isJsonSource(data)
      ? await validateSourceJson(
          templateBuffer,
          data === '-' ? await readStdin() : await readFile(resolve(data), 'utf8'),
          { depth: cli.depth },
        )
      : await validateSource(templateBuffer, toArrayBuffer(await readFile(resolve(data))), {
          depth: cli.depth,
        });

    if (cli.json) {
      process.stdout.write(JSON.stringify(report, null, 2) + '\n');
    } else if (!cli.quiet) {
      printValidationReport(report);
    }
    return report.ok ? 0 : 1;
  }

  const options: ConvertOptions = {
    inputs: await resolveInputs(cli),
    engine: cli.engine,
  };

  if (cli.command === 'preview') {
    const result = isJsonSource(data)
      ? await previewJson(
          templateBuffer,
          data === '-' ? await readStdin() : await readFile(resolve(data), 'utf8'),
          options,
        )
      : await preview(templateBuffer, toArrayBuffer(await readFile(resolve(data))), options);
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    return 0;
  }

  const files = isJsonSource(data)
    ? await convertJson(
        templateBuffer,
        data === '-' ? await readStdin() : await readFile(resolve(data), 'utf8'),
        options,
      )
    : await convert(templateBuffer, toArrayBuffer(await readFile(resolve(data))), options);

  const written = await writeOutputs(files, cli);
  const warnings = files.flatMap((f) => f.warnings.map((w) => ({ file: f.filename, ...w })));

  if (cli.json) {
    process.stdout.write(
      JSON.stringify({ files: written, count: files.length, warnings }, null, 2) + '\n',
    );
  } else if (!cli.quiet) {
    // Summary goes to stderr so `--json`-less runs can still be piped
    // without the report contaminating stdout.
    for (const w of warnings) console.error(`xl3: warning: ${w.file}: ${w.message}`);
    console.error(`xl3: wrote ${written.length} file(s)`);
    for (const w of written) console.error(`  ${w}`);
  }
  return 0;
}

try {
  process.exit(await main());
} catch (e) {
  if (isXtlError(e)) {
    // ADR-0015: `code` is the stable contract a host dispatches on, so it
    // leads the line and is a machine-readable field under --json.
    if (process.argv.includes('--json')) {
      process.stderr.write(
        JSON.stringify({ error: { code: e.code, message: e.message } }, null, 2) + '\n',
      );
    } else {
      console.error(`xl3: ${e.code}: ${e.message}`);
    }
  } else {
    console.error(`xl3: ${(e as Error).message ?? String(e)}`);
  }
  process.exit(1);
}
