import type { OutputFile, XtlWarning } from '@xl3-lang/xl3';

export type ConversionWarning = XtlWarning & { filename?: string };

function warningKey(warning: XtlWarning): string {
  return JSON.stringify([warning.code, warning.message, warning.location ?? null]);
}

export function collectConversionWarnings(
  previewWarnings: XtlWarning[],
  outputs: OutputFile[],
): ConversionWarning[] {
  const outputWarnings: ConversionWarning[] = [];
  const outputKeys = new Set<string>();
  for (const output of outputs) {
    const fileKeys = new Set<string>();
    for (const warning of output.warnings) {
      const key = warningKey(warning);
      outputKeys.add(key);
      if (fileKeys.has(key)) continue;
      fileKeys.add(key);
      outputWarnings.push({ ...warning, filename: output.filename });
    }
  }

  // Filename warnings occur in both preview and conversion. Prefer the
  // conversion copy with its file context, while retaining preview-only
  // diagnostics (e.g. missing columns) and identical warnings in other files.
  return previewWarnings
    .filter((warning) => !outputKeys.has(warningKey(warning)))
    .concat(outputWarnings);
}
