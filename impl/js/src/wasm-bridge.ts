/**
 * Optional `xl3-wasm` acceleration bridge.
 *
 * Phase 2 Task 2.4 (PLAN.md in xl3-rs §5): when the runtime can load
 * `xl3-wasm` and the template stays inside the supported feature
 * matrix, the WASM engine renders the file 3–4× faster than the
 * ExcelJS path. When it can't, this module returns `null` and the
 * caller falls back to the JS implementation.
 *
 * Design goals:
 * - Zero hard dependency. `xl3-wasm` is **not** in `package.json`;
 *   we resolve it via `import()` at runtime so consumers without it
 *   installed still get the ExcelJS path.
 * - One-shot init. The first caller pays the wasm instantiation cost;
 *   subsequent calls reuse the cached module.
 * - Conservative match shape. The bridge exposes the same surface as
 *   xl3 (TS) ─ `convert(template, source, inputs)` returning the same
 *   `OutputFile[]` shape ─ so the caller decides on/off, not "how".
 */

import type { InputSpec, OutputFile, PreviewResult, XtlWarning } from './types.js';
import type { StyleManifest } from './manifest.js';

/** xl3-wasm's JS surface, as emitted by wasm-bindgen + the bytes API
 *  we land in `xl3-rs/crates/xl3-wasm/src/lib.rs`. */
interface WasmExports {
  default?: (init?: unknown) => Promise<unknown>;
  /** Versioned correctness contract, independent of the package version. */
  xl3Compatibility?: () => string;
  convert(
    template: Uint8Array,
    data: Uint8Array,
    inputs: Record<string, unknown>,
    manifest?: StyleManifest,
  ): WasmOutputFile[];
  readTemplateInputs(template: Uint8Array): WasmInputSpec[];
  preview(template: Uint8Array, data: Uint8Array): WasmPreviewResult;
}

// Installing an older backend must not silently change successful outputs.
// A backend may claim this profile only after passing the JS source/output
// contract, including filtered aggregates and empty-output semantics. See
// docs/wasm-compatibility.md. Unversioned artifacts (including 0.2.1) are
// deliberately ineligible; a successful import is not a compatibility test.
export const WASM_COMPATIBILITY_PROFILE = 'xl3-source-output/1';

export function isWasmCompatible(engine: WasmExports): boolean {
  try {
    return (
      typeof engine.convert === 'function' &&
      typeof engine.preview === 'function' &&
      typeof engine.readTemplateInputs === 'function' &&
      typeof engine.xl3Compatibility === 'function' &&
      engine.xl3Compatibility() === WASM_COMPATIBILITY_PROFILE
    );
  } catch {
    return false;
  }
}

export function assertWasmCompatible(engine: WasmExports): void {
  if (!isWasmCompatible(engine)) {
    throw new Error(
      `The installed xl3-wasm backend does not declare the required compatibility profile "${WASM_COMPATIBILITY_PROFILE}"; use engine: "js" or "auto". Unversioned backends, including xl3-wasm@0.2.1, are not supported.`,
    );
  }
}

interface WasmOutputFile {
  filename: string;
  data: Uint8Array;
  warnings: { message: string }[];
}

interface WasmInputSpec {
  name: string;
  kind: string;
  required: boolean;
  default: string | null;
  label: string | null;
  description: string | null;
  options: string[];
}

interface WasmPreviewResult {
  files: { filename: string; sheets: { name: string }[] }[];
  sources: { name: string; headers: string[]; rowCount: number }[];
}

let cached: WasmExports | null | undefined; // undefined = untried; null = unavailable
let initPromise: Promise<WasmExports | null> | null = null;

/**
 * Resolve `xl3-wasm` if installed and instantiable in this runtime;
 * otherwise return `null` (no throw). Idempotent / cached.
 */
export async function tryLoadWasmEngine(): Promise<WasmExports | null> {
  if (cached !== undefined) return cached;
  if (initPromise) return initPromise;
  initPromise = (async () => {
    try {
      // `xl3-wasm` is optional. Tools that statically resolve imports
      // (Vite, esbuild, webpack) try to bundle anything they can see;
      // wrap the specifier so they leave it as a runtime import and
      // fall through to the catch when the package isn't installed.
      const specifier = 'xl3-wasm';
      const mod = (await import(
        /* webpackIgnore: true */
        /* @vite-ignore */
        specifier
      )) as WasmExports;
      if (typeof mod.default === 'function') {
        // wasm-pack web target's init() auto-fetches the .wasm in
        // browsers but cannot fetch file:// URLs in Node. Detect Node
        // and feed the wasm bytes from the filesystem; in browsers
        // leave the arg-less init() path alone.
        const isNode =
          typeof process !== 'undefined' &&
          !!(process as { versions?: { node?: string } }).versions?.node;
        if (isNode) {
          // Same trick as `xl3-wasm` above: webpack errors on the
          // `node:` scheme when bundling for the browser even though
          // this branch is Node-only, so hide the specifiers behind a
          // runtime indirection it can't statically resolve.
          const nodeImport = (specifier: string) =>
            import(
              /* webpackIgnore: true */
              /* @vite-ignore */
              specifier
            );
          const [{ readFile }, { fileURLToPath }, { createRequire }] = (await Promise.all([
            nodeImport('node:fs/promises'),
            nodeImport('node:url'),
            nodeImport('node:module'),
          ])) as [
            typeof import('node:fs/promises'),
            typeof import('node:url'),
            typeof import('node:module'),
          ];
          const require = createRequire(import.meta.url);
          const jsPath = require.resolve('xl3-wasm');
          const wasmPath = jsPath.replace(/xl3_wasm\.js$/, 'xl3_wasm_bg.wasm');
          const wasmBytes = await readFile(
            wasmPath.startsWith('file://') ? fileURLToPath(wasmPath) : wasmPath,
          );
          await mod.default({ module_or_path: wasmBytes });
        } else {
          await mod.default();
        }
      }
      cached = mod;
    } catch {
      cached = null;
    }
    return cached;
  })();
  return initPromise;
}

/** Reset the cache so the next call re-attempts the load. Used by tests. */
export function _resetWasmEngineCache(): void {
  cached = undefined;
  initPromise = null;
}

/**
 * Run the WASM `convert` and map its output into xl3 (TS)'s
 * `OutputFile[]` shape. Throws if the engine is missing — callers
 * should only enter this path after `tryLoadWasmEngine()` succeeded.
 */
export function wasmConvert(
  engine: WasmExports,
  templateBuffer: ArrayBuffer,
  sourceBuffer: ArrayBuffer,
  inputs: Record<string, unknown> | undefined,
  manifest: StyleManifest | undefined,
): OutputFile[] {
  const template = new Uint8Array(templateBuffer);
  const source = new Uint8Array(sourceBuffer);
  const raw = invokeWithCode(() => engine.convert(template, source, inputs ?? {}, manifest));
  return raw.map((f) => ({
    filename: f.filename,
    // Copy out of the wasm linear-memory slice so the buffer survives
    // the next wasm allocation.
    data: new Uint8Array(f.data),
    warnings: f.warnings.map(mapWasmWarning),
  }));
}

/**
 * Invoke a wasm-bindgen call and re-throw any error with an attached
 * `.code` matching xl3 (TS)'s `XtlError`. The Rust core formats its
 * errors as `[xl3/<ns>/<name>] <message>`; we strip the prefix and
 * lift the bracketed code onto the JS Error so conformance runners
 * (ADR-0015) and host catch sites can branch on it without parsing
 * the message themselves.
 */
function invokeWithCode<T>(fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    if (e instanceof Error) {
      const m = /^\[(xl3\/[a-z0-9/_-]+)\]\s*(.*)$/i.exec(e.message);
      if (m) {
        (e as Error & { code?: string }).code = m[1];
        e.message = m[2];
      }
    }
    throw e;
  }
}

export function wasmReadTemplateInputs(
  engine: WasmExports,
  templateBuffer: ArrayBuffer,
): InputSpec[] {
  const template = new Uint8Array(templateBuffer);
  const raw = engine.readTemplateInputs(template);
  return raw.map((spec) => ({
    name: spec.name,
    // xl3-wasm uses `kind: 'other'` for unspecified inputs; xl3 (TS)
    // doesn't model that — fall back to 'text', which is the same
    // behavioural default the TS parser applies.
    type: ((['text', 'number', 'date', 'select'] as const).includes(spec.kind as InputSpec['type'])
      ? spec.kind
      : 'text') as InputSpec['type'],
    required: spec.required,
    default: spec.default ?? undefined,
    label: spec.label ?? undefined,
    description: spec.description ?? undefined,
    options: spec.options,
  }));
}

export function wasmPreview(
  engine: WasmExports,
  templateBuffer: ArrayBuffer,
  sourceBuffer: ArrayBuffer,
): Pick<PreviewResult, 'files' | 'sources'> {
  const template = new Uint8Array(templateBuffer);
  const source = new Uint8Array(sourceBuffer);
  const raw = engine.preview(template, source);
  return {
    files: raw.files.map((f) => ({
      filename: f.filename,
      sheets: f.sheets.map((s) => ({ name: s.name, rowCount: 0 })),
    })),
    sources: raw.sources.map((s) => ({
      name: s.name,
      // xl3-wasm's preview omits sheet/table identity (it speaks
      // post-resolution rows). The JS type contract requires them; we
      // surface empty strings as a documented placeholder, and hosts
      // that need them should call the JS-engine preview.
      sheet: '',
      table: '',
      headers: s.headers,
      rowCount: s.rowCount,
    })),
  };
}

/**
 * xl3-wasm encodes warnings as `{ message }` only. Recover the
 * structured `XtlWarningCode` from the message prefix when the
 * Rust side wrote one (see `xl3_core::errors`), else stamp the
 * generic filename-sanitisation code that matches its current
 * surface (ADR-0002).
 */
function mapWasmWarning(w: { message: string }): XtlWarning {
  const m = /^\[(xl3w\/[a-z0-9/_-]+)\]\s*(.*)$/i.exec(w.message);
  if (m) {
    return { code: m[1] as XtlWarning['code'], message: m[2] };
  }
  // The wasm side emits filename-sanitisation warnings without a
  // bracketed code prefix today. Map them to the documented code
  // so JS callers don't have to special-case the bare message form.
  if (/sanitized to/.test(w.message)) {
    return { code: 'xl3w/filename/sanitized', message: w.message };
  }
  return { code: 'xl3w/filename/sanitized', message: w.message };
}
