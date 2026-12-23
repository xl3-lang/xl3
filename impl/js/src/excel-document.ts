import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import { restoreHeldRules, writeHoldingRules, type HeldRule } from './cf-rule-writer.js';
import { xtlError } from './error-codes.js';
import {
  extendSqref,
  firstCellOf,
  hasRelativeRowReference,
  reanchorDerivedFormula,
  removeRowsFromSqref,
  replicatedRowsFor,
  rowAfterRemoval,
  parseSqref,
  shiftSubRange,
} from './range-extension.js';
import type { DataBlock, XtlWarning } from './types.js';

/**
 * Fixed timestamp written into every output zip entry.
 *
 * ExcelJS appends entries to its zip without a `date`, so the zip layer
 * fills in `new Date()` per entry. That made two renders of identical
 * inputs differ in raw bytes whenever they straddled a DOS-timestamp
 * tick — the workbook content was identical, but "same inputs, same
 * bytes" was not literally true.
 *
 * Deliberately **not** `SOURCE_DATE_EPOCH`, which
 * `scripts/deterministic-xlsx.mjs` honors for build-time asset
 * generation. That convention is right for a build; it is wrong here.
 * A library that read the environment would produce different bytes on
 * a host that happens to set the variable — the opposite of
 * STABILITY.md's promise that output does not depend on the host.
 *
 * 1980-01-01 is the earliest date the DOS timestamp field can encode:
 * the conventional "no meaningful timestamp" marker in reproducible
 * builds, and unmistakably not a real modification time.
 *
 * Document timestamps (`docProps/core.xml`) are left alone. They come
 * from the template and are preserved workbook properties (ADR-0032,
 * fixture 120-workbook-properties-preserved); rewriting them would
 * trade one determinism problem for a preservation bug.
 */
export const ZIP_ENTRY_DATE = new Date('1980-01-01T00:00:00Z');

/**
 * Rewrite every zip entry's mod-time to a fixed value. JSZip carries
 * already-compressed entries through rather than recompressing them, so
 * this is a header rewrite: measured at 2-7 ms from 10k to 500k cells,
 * against ~12.5 s for a 2M-cell render.
 */
async function pinZipEntryDates(
  buf: ArrayBuffer | Uint8Array,
  held: HeldRule[],
): Promise<Uint8Array> {
  const zip = await JSZip.loadAsync(buf);
  await restoreHeldRules(zip, held);
  for (const name of Object.keys(zip.files)) {
    const entry = zip.files[name];
    if (entry) entry.date = ZIP_ENTRY_DATE;
  }
  // `uint8array`, not `arraybuffer`, keeps one runtime shape in Node and the
  // browser and can be passed directly to Node file APIs or a browser Blob.
  // Before 1.0 the public declaration incorrectly claimed ArrayBuffer while
  // this function had always returned Uint8Array; the RC contract now names
  // the runtime truth explicitly.
  return zip.generateAsync({
    type: 'uint8array',
    compression: 'DEFLATE',
  });
}

export interface WorkbookDocument {
  removeAuxiliarySheets(): void;
  getWorksheet(name: string): ExcelJS.Worksheet | undefined;
  hasWorksheet(name: string): boolean;
  removeWorksheet(name: string): void;
  cloneWorksheet(sourceName: string, targetName: string): ExcelJS.Worksheet | undefined;
  spliceRowsPreservingMerges(
    sheet: ExcelJS.Worksheet,
    start: number,
    deleteCount: number,
    rows?: unknown[][],
  ): void;
  writeBuffer(): Promise<Uint8Array>;
}

export class ExcelJsWorkbookDocument implements WorkbookDocument {
  private workbook: ExcelJS.Workbook;

  private constructor(workbook: ExcelJS.Workbook) {
    this.workbook = workbook;
  }

  static async fromTemplate(templateWorkbook: ExcelJS.Workbook): Promise<ExcelJsWorkbookDocument> {
    // Rules that ExcelJS cannot write are written over their markers, or
    // this round trip would drop them before rendering starts (#217).
    const { buffer, held } = await writeHoldingRules(templateWorkbook);
    let buf: ArrayBuffer | ExcelJS.Buffer = buffer;
    if (held.length > 0) {
      const zip = await JSZip.loadAsync(buffer);
      await restoreHeldRules(zip, held);
      buf = await zip.generateAsync({ type: 'arraybuffer' });
    }
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(buf as ArrayBuffer);
    return new ExcelJsWorkbookDocument(workbook);
  }

  removeAuxiliarySheets() {
    // ADR-0011: reserved sheets are dunder-wrapped (`__config__`,
    // `__inputs__`, `__sources__`, `__lists__`, `__render__`). Unknown
    // lower-case dunder names are rejected at parse time. Ordinary names
    // such as `_Report` and `__Render__` remain output worksheets.
    for (const ws of [...this.workbook.worksheets]) {
      if (/^__[a-z]+__$/.test(ws.name)) {
        this.workbook.removeWorksheet(ws.id);
      }
    }
  }

  getWorksheet(name: string) {
    return this.workbook.getWorksheet(name);
  }

  hasWorksheet(name: string) {
    return Boolean(this.workbook.getWorksheet(name));
  }

  removeWorksheet(name: string) {
    const sheet = this.workbook.getWorksheet(name);
    if (sheet) this.workbook.removeWorksheet(sheet.id);
  }

  cloneWorksheet(sourceName: string, targetName: string) {
    const srcSheet = this.workbook.getWorksheet(sourceName);
    if (!srcSheet) return undefined;

    // Forward sheet-level properties (defaultRowHeight, defaultColWidth, …)
    // and views so empty rows render at the same default height as the
    // template instead of Excel's hardcoded 15.
    const newSheet = this.workbook.addWorksheet(targetName, {
      properties: srcSheet.properties ? { ...srcSheet.properties } : undefined,
      pageSetup: srcSheet.pageSetup ? { ...srcSheet.pageSetup } : undefined,
      views: srcSheet.views ? srcSheet.views.map((v) => ({ ...v })) : undefined,
    });
    copyWorksheet(srcSheet, newSheet);
    return newSheet;
  }

  spliceRowsPreservingMerges(
    sheet: ExcelJS.Worksheet,
    start: number,
    deleteCount: number,
    rows: unknown[][] = [],
  ) {
    const rowDelta = rows.length - deleteCount;
    const preserveFromRow = deleteCount > 0 ? start + deleteCount : start;
    const saved = saveMergesFromRow(sheet, preserveFromRow);
    for (const merge of saved) {
      try {
        sheet.unMergeCells(merge.top, merge.left, merge.bottom, merge.right);
      } catch {
        /* ok */
      }
    }

    // ADR-0040: outline-level is preservation matrix entry "P". ExcelJS
    // spliceRows rebuilds row metadata on shifted rows, so capture
    // outline-levels for rows >= preserveFromRow before splicing and
    // restore them on the post-shift row numbers.
    const savedOutlineLevels = saveOutlineLevelsFromRow(sheet, preserveFromRow);

    spliceRowsChunked(sheet, start, deleteCount, rows);

    for (const merge of saved) {
      try {
        sheet.mergeCells(merge.top + rowDelta, merge.left, merge.bottom + rowDelta, merge.right);
      } catch {
        /* overlap guard */
      }
    }

    for (const [rowNum, level] of savedOutlineLevels) {
      const target = sheet.getRow(rowNum + rowDelta);
      target.outlineLevel = level;
    }
  }

  async writeBuffer(): Promise<Uint8Array> {
    const { buffer, held } = await writeHoldingRules(this.workbook);
    return pinZipEntryDates(buffer as ArrayBuffer, held);
  }
}

// `fn(...arr)` is subject to the engine's argument-count limit (V8 caps
// around 64k); large data blocks (80k+ source rows) used to overflow the
// call stack inside ExcelJS `spliceRows`. Insert in bounded chunks instead
// of one giant spread. Chunks are appended in ascending order, so each
// insertion only shifts the (small) tail below the block once per chunk.
const SPLICE_CHUNK = 2_000;

function spliceRowsChunked(
  sheet: ExcelJS.Worksheet,
  start: number,
  deleteCount: number,
  rows: unknown[][],
) {
  if (rows.length <= SPLICE_CHUNK) {
    sheet.spliceRows(start, deleteCount, ...rows);
    return;
  }
  sheet.spliceRows(start, deleteCount, ...rows.slice(0, SPLICE_CHUNK));
  for (let i = SPLICE_CHUNK; i < rows.length; i += SPLICE_CHUNK) {
    // ExcelJS insertRows spreads internally too — keep chunks bounded.
    sheet.insertRows(start + i, rows.slice(i, i + SPLICE_CHUNK));
  }
}

interface MergeRect {
  top: number;
  left: number;
  bottom: number;
  right: number;
}

function saveOutlineLevelsFromRow(
  sheet: ExcelJS.Worksheet,
  fromRow: number,
): Array<[number, number]> {
  const result: Array<[number, number]> = [];
  // actualRowCount counts value-bearing rows, not the last row index.
  // Include sparse/style-only rows without allocating rows for the gaps.
  const lastRow = sheet.rowCount;
  for (let r = fromRow; r <= lastRow; r++) {
    const level = sheet.findRow(r)?.outlineLevel;
    if (level !== undefined && level > 0) {
      result.push([r, level]);
    }
  }
  return result;
}

function saveMergesFromRow(sheet: ExcelJS.Worksheet, fromRow: number): MergeRect[] {
  const result: MergeRect[] = [];
  const merges = sheet.model.merges ?? [];
  for (const merge of merges) {
    const decoded = decodeMerge(merge as string);
    if (decoded && decoded.top >= fromRow) result.push(decoded);
  }
  return result;
}

function decodeMerge(ref: string): MergeRect | null {
  const parts = ref.split(':');
  if (parts.length !== 2) return null;
  const topLeft = decodeCell(parts[0]!);
  const bottomRight = decodeCell(parts[1]!);
  if (!topLeft || !bottomRight) return null;
  return {
    top: topLeft.row,
    left: topLeft.col,
    bottom: bottomRight.row,
    right: bottomRight.col,
  };
}

function decodeCell(ref: string): { row: number; col: number } | null {
  const match = ref.match(/^([A-Z]+)(\d+)$/);
  if (!match) return null;
  let col = 0;
  for (const ch of match[1]!) {
    col = col * 26 + (ch.charCodeAt(0) - 64);
  }
  return { row: Number(match[2]), col };
}

// ADR-0002: Output filename sanitization.
//
// The rules are spec-normative (see spec/evaluation.md "Output Filenames" and
// spec/decisions/0002-filename-sanitization.md). Steps 1-3 transform the
// filename; steps 4-5 are error conditions.
// The control-code range is the Excel/Windows filename contract, not user input.
// eslint-disable-next-line no-control-regex
const FORBIDDEN_FILENAME_CHARS = /[<>:"/\\|?*\x00-\x1f]/g;
const RESERVED_DEVICE_NAMES = new Set([
  'CON',
  'PRN',
  'AUX',
  'NUL',
  'COM1',
  'COM2',
  'COM3',
  'COM4',
  'COM5',
  'COM6',
  'COM7',
  'COM8',
  'COM9',
  'LPT1',
  'LPT2',
  'LPT3',
  'LPT4',
  'LPT5',
  'LPT6',
  'LPT7',
  'LPT8',
  'LPT9',
]);

export interface SanitizedFilename {
  filename: string;
  changed: boolean;
  warnings: XtlWarning[];
}

export function sanitizeFilename(rendered: string): SanitizedFilename {
  // 1. Replace forbidden characters with `_`.
  let s = rendered.replace(FORBIDDEN_FILENAME_CHARS, '_');

  // 2. Trim leading/trailing whitespace and trailing dots.
  s = s.replace(/^\s+/, '').replace(/[\s.]+$/, '');

  // Split into basename + extension. A leading "." with no other dot means
  // the basename is empty (e.g., ".xlsx" — invalid output filename).
  const splitFilename = (input: string): { base: string; ext: string } => {
    const lastDot = input.lastIndexOf('.');
    if (lastDot > 0) return { base: input.slice(0, lastDot), ext: input.slice(lastDot) };
    if (lastDot === 0) return { base: '', ext: input };
    return { base: input, ext: '' };
  };

  // 3. Reserved name guard on the basename.
  const { base, ext } = splitFilename(s);
  if (RESERVED_DEVICE_NAMES.has(base.toUpperCase())) {
    s = base + '_' + ext;
  }

  // 4. Empty filename or empty basename → error.
  const finalParts = splitFilename(s);
  if (s === '' || finalParts.base === '') {
    throw xtlError(
      'xl3/filename/empty',
      `Output filename "${rendered}" sanitized to an empty string and is invalid.`,
    );
  }

  // 5. Length cap (UTF-8 bytes).
  const byteLen = new TextEncoder().encode(s).length;
  if (byteLen > 255) {
    throw xtlError(
      'xl3/filename/too-long',
      `Output filename "${s}" is ${byteLen} bytes; exceeds the 255-byte limit.`,
    );
  }

  const warnings: XtlWarning[] =
    s !== rendered
      ? [
          {
            code: 'xl3w/filename/sanitized',
            message: `Output filename "${rendered}" sanitized to "${s}"`,
            location: s,
          },
        ]
      : [];
  return { filename: s, changed: s !== rendered, warnings };
}

/** Excel's sheet-name limit, in UTF-16 code units, as Excel and ExcelJS count. */
const SHEET_NAME_MAX = 31;

/**
 * The name a rendered sheet is written under. It is exactly the name the
 * writer keeps, so the planner checks collisions on the final name and
 * preview shows what conversion writes (#157).
 */
export function sanitizeSheetName(name: string): string {
  // Excel forbids ` : \ / ? * [ ] ` in sheet names. Map brackets to parens so
  // labels like "[SNF]SOOP_xxx" render as "(SNF)SOOP_xxx" instead of being
  // mangled into "_SNF_SOOP_xxx".
  let s = name
    .replace(/\[/g, '(')
    .replace(/\]/g, ')')
    .replace(/[:\\/?*]/g, '_');
  // The limit counts UTF-16 code units, so a character outside the BMP
  // (an emoji) counts twice. Cut before a surrogate pair rather than
  // through it: ExcelJS cut 31 code points to 31 units and kept half of
  // the last pair.
  if (s.length > SHEET_NAME_MAX) {
    const end = isHighSurrogate(s.charCodeAt(SHEET_NAME_MAX - 1))
      ? SHEET_NAME_MAX - 1
      : SHEET_NAME_MAX;
    s = s.slice(0, end);
  }
  // Excel rejects a name that starts or ends with an apostrophe, and the
  // name "History", which it reserves; the writer throws on both.
  s = s.replace(/^'|'$/g, '_');
  if (s.toLowerCase() === 'history') s = `${s}_`;
  return s || 'Sheet';
}

function isHighSurrogate(unit: number): boolean {
  return unit >= 0xd800 && unit <= 0xdbff;
}

function copyWorksheet(src: ExcelJS.Worksheet, dst: ExcelJS.Worksheet) {
  // ExcelJS does not expose these collections in its worksheet typings.
  // Each output needs independent rules because range expansion mutates them.
  type PreservationMetadata = {
    conditionalFormattings: ExcelJS.ConditionalFormattingOptions[];
    dataValidations: { model: Record<string, ExcelJS.DataValidation> };
    sheetProtection: Record<string, unknown> | null;
  };
  const source = src as unknown as PreservationMetadata;
  const target = dst as unknown as PreservationMetadata;
  target.conditionalFormattings = cloneMetadata(source.conditionalFormattings);
  target.dataValidations.model = cloneMetadata(source.dataValidations.model);
  target.sheetProtection = cloneMetadata(source.sheetProtection);

  src.columns.forEach((col, i) => {
    if (col.width) {
      const dstCol = dst.getColumn(i + 1);
      dstCol.width = col.width;
    }
  });

  src.eachRow({ includeEmpty: true }, (srcRow, rowNumber) => {
    const dstRow = dst.getRow(rowNumber);
    // Only copy explicit heights — leave undefined rows alone so Excel falls
    // back to the worksheet's defaultRowHeight (which we forwarded above).
    if (srcRow.height !== undefined) dstRow.height = srcRow.height;
    // ADR-0040: outline level preservation (P) — copy verbatim per row.
    if (srcRow.outlineLevel !== undefined && srcRow.outlineLevel > 0) {
      dstRow.outlineLevel = srcRow.outlineLevel;
    }

    srcRow.eachCell({ includeEmpty: true }, (srcCell, colNumber) => {
      const dstCell = dstRow.getCell(colNumber);
      dstCell.value = srcCell.value;
      if (srcCell.style) dstCell.style = { ...srcCell.style };
      if (srcCell.note !== undefined) dstCell.note = cloneMetadata(srcCell.note);
    });

    dstRow.commit();
  });

  src.model.merges?.forEach((merge) => {
    dst.mergeCells(merge);
  });

  // Copy images. Both sheets share the same workbook,
  // so we reuse the existing imageId in the workbook's media collection.
  const images = src.getImages?.() ?? [];
  for (const img of images) {
    const imageId = Number(img.imageId);
    if (Number.isNaN(imageId)) continue;
    dst.addImage(imageId, img.range);
  }
}

function cloneMetadata<T>(value: T): T {
  if (value instanceof Date) return new Date(value.getTime()) as T;
  if (Array.isArray(value)) return value.map(cloneMetadata) as T;
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, cloneMetadata(entry)]),
    ) as T;
  }
  return value;
}

type DetachedMerge = MergeRect & { slaveStyles: Map<string, Partial<ExcelJS.Style>> };

function snapshotMergeStyles(sheet: ExcelJS.Worksheet, merge: MergeRect): DetachedMerge {
  const slaveStyles = new Map<string, Partial<ExcelJS.Style>>();
  for (let row = merge.top; row <= merge.bottom; row++) {
    for (let col = merge.left; col <= merge.right; col++) {
      if (row === merge.top && col === merge.left) continue;
      slaveStyles.set(
        `${row - merge.top},${col - merge.left}`,
        cloneMetadata(sheet.getCell(row, col).style),
      );
    }
  }
  return { ...merge, slaveStyles };
}

function sameStyle(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  return (
    keys.length === Object.keys(right).length &&
    keys.every((key) => Object.hasOwn(right, key) && sameStyle(left[key], right[key]))
  );
}

type BlockRectangle = Pick<
  DataBlock,
  'startRow' | 'endRow' | 'templateColStart' | 'templateColEnd'
>;

/**
 * Apply all empty-block deletions to the final rendered layout at once.
 * Deleting one block at a time can move a footer or another block through a
 * still-present template that is also scheduled for deletion. Only surviving
 * cells, merges, and rendered block footprints can collide in the final plan.
 *
 * Returns the plan: the row a cell ends on, or `null` for a cell of a
 * removed block.
 */
export function deleteEmptyBlockRows(
  sheet: ExcelJS.Worksheet,
  deletions: readonly { block: BlockRectangle; movingBlocks: readonly BlockRectangle[] }[],
  survivingBlocks: readonly BlockRectangle[],
): (row: number, col: number) => number | null {
  const inside = (row: number, col: number, block: BlockRectangle) =>
    row >= block.startRow &&
    row <= block.endRow &&
    col >= block.templateColStart &&
    col <= block.templateColEnd;
  const targetRow = (row: number, col: number): number | null => {
    if (deletions.some(({ block }) => inside(row, col, block))) return null;
    let target = row;
    for (const { block, movingBlocks } of deletions) {
      if (
        row > block.endRow &&
        movingBlocks.some(
          (owner) =>
            row >= owner.startRow && col >= owner.templateColStart && col <= owner.templateColEnd,
        )
      )
        target -= block.endRow - block.startRow + 1;
    }
    return target;
  };

  const merges = (sheet.model.merges ?? []).flatMap((ref) => {
    const rect = decodeMerge(ref as string);
    return rect ? [{ ...rect, target: targetRow(rect.top, rect.left) }] : [];
  });
  const mergesByMaster = new Map(merges.map((m) => [`${m.top},${m.left}`, m]));
  const occupied = new Map<string, string>();
  const reserve = (row: number, col: number, sourceRow: number) => {
    const target = `${row},${col}`;
    const source = `${sourceRow},${col}`;
    const previous = occupied.get(target);
    if (row < 1 || (previous !== undefined && previous !== source)) {
      throw xtlError(
        'xl3/block/overlap',
        `Removing empty blocks would overwrite ${sheet.name}!${sheet.getColumn(col).letter}${row}`,
      );
    }
    occupied.set(target, source);
  };
  const cells: {
    row: number;
    col: number;
    target: number | null;
    value: ExcelJS.CellValue;
    style: Partial<ExcelJS.Style>;
  }[] = [];
  sheet.eachRow({ includeEmpty: true }, (row, rowNumber) => {
    row.eachCell({ includeEmpty: true }, (cell, col) => {
      if (cell.value === null && !cell.isMerged && Object.keys(cell.style).length === 0) return;
      const merge = cell.isMerged
        ? mergesByMaster.get(`${cell.master.row},${cell.master.col}`)
        : undefined;
      const target = merge
        ? merge.target === null
          ? null
          : merge.target + rowNumber - merge.top
        : targetRow(rowNumber, col);
      if (target !== null) reserve(target, col, rowNumber);
      if (target !== rowNumber) {
        cells.push({
          row: rowNumber,
          col,
          target,
          value: cell.isMerged && cell.master.address !== cell.address ? null : cell.value,
          style: cloneMetadata(cell.style),
        });
      }
    });
  });

  // Reserve even empty template cells: a surviving block must not capture a
  // stationary side value/style/merge simply because its own cell was blank.
  // These rectangles include every row produced by the preceding expansion.
  const rowMetadata: { row: number; height: ExcelJS.Row['height']; outlineLevel: number }[] = [];
  for (const block of survivingBlocks) {
    for (let row = block.startRow; row <= block.endRow; row++) {
      const target = targetRow(row, block.templateColStart);
      if (target === null) continue;
      if (target !== row) {
        const original = sheet.getRow(row);
        rowMetadata.push({
          row: target,
          height: original.height,
          outlineLevel: original.outlineLevel ?? 0,
        });
      }
      for (let col = block.templateColStart; col <= block.templateColEnd; col++) {
        reserve(target, col, row);
      }
    }
  }

  // Validate the complete plan before changing the worksheet. Merge slaves
  // follow their master's ownership, including slaves outside its columns.
  for (const merge of merges) {
    if (merge.target === merge.top) continue;
    sheet.unMergeCells(merge.top, merge.left, merge.bottom, merge.right);
  }
  for (const cell of cells) {
    const original = sheet.getCell(cell.row, cell.col);
    original.value = null;
    original.style = {};
  }
  for (const cell of cells) {
    if (cell.target === null) continue;
    const target = sheet.getCell(cell.target, cell.col);
    target.value = cell.value;
    target.style = cell.style;
  }
  for (const merge of merges) {
    if (merge.target === null || merge.target === merge.top) continue;
    sheet.mergeCells(
      merge.target,
      merge.left,
      merge.target + merge.bottom - merge.top,
      merge.right,
    );
  }
  // Height and outline level are the whole row's. A moved row brings the
  // ones it has; one that has none leaves the target row's alone, which a
  // block beside it may have set.
  for (const row of rowMetadata) {
    const target = sheet.getRow(row.row);
    if (row.height !== undefined) target.height = row.height;
    if (row.outlineLevel > 0) target.outlineLevel = row.outlineLevel;
  }
  return targetRow;
}

/** Remove a vertical block, retaining stationary columns outside its dependent blocks. */
export function deleteBlockRows(
  sheet: ExcelJS.Worksheet,
  block: Pick<DataBlock, 'startRow' | 'endRow' | 'templateColStart' | 'templateColEnd'>,
  movesCell?: (row: number, col: number) => boolean,
): void {
  const { startRow, endRow, templateColStart, templateColEnd } = block;
  const count = endRow - startRow + 1;
  const inside = (col: number) => col >= templateColStart && col <= templateColEnd;
  const moves = movesCell ?? ((_row: number, col: number) => inside(col));
  const outsideMerge = (cell: ExcelJS.Cell) =>
    cell.isMerged && !moves(Number(cell.master.row), Number(cell.master.col));
  const movedMerges: DetachedMerge[] = [];
  // A downstream block can move into a column that was stationary above it.
  // Reject occupied destinations even if that template cell is blank: otherwise
  // the next block would capture the outside value as part of its own template.
  if (movesCell) {
    sheet.eachRow({ includeEmpty: true }, (row, rowNumber) => {
      if (rowNumber < startRow) return;
      row.eachCell({ includeEmpty: true }, (cell, col) => {
        if (
          !moves(rowNumber, col) &&
          moves(rowNumber + count, col) &&
          (cell.value !== null || cell.isMerged || Object.keys(cell.style).length > 0)
        ) {
          throw xtlError(
            'xl3/block/overlap',
            `Moving a downstream block to ${sheet.name}!${cell.address} would overwrite an outside cell`,
          );
        }
      });
    });
  }
  // A merge owned by the block can extend into neighboring columns.
  // Refuse a move that would overwrite those cells or intersect their
  // merges instead of silently discarding data in ExcelJS.mergeCells.
  for (const ref of sheet.model.merges ?? []) {
    const merge = decodeMerge(ref as string);
    if (!merge || !moves(merge.top, merge.left) || merge.top <= endRow) continue;
    for (let r = merge.top - count; r <= merge.bottom - count; r++) {
      for (let c = templateColEnd + 1; c <= merge.right; c++) {
        if (moves(merge.top, c)) continue;
        const target = sheet.getCell(r, c);
        const master = target.master;
        if (
          target.isMerged &&
          moves(Number(master.row), Number(master.col)) &&
          Number(master.row) >= startRow
        ) {
          continue; // This merge will itself be removed or shifted.
        }
        if (target.value !== null || target.isMerged) {
          throw xtlError(
            'xl3/block/overlap',
            `Moving merged range ${sheet.name}!${ref} would overwrite outside cell ${target.address}`,
          );
        }
      }
    }
  }
  // Unmerge only ranges owned by the deleted block's columns. Neighboring
  // merges retain their coordinates, even when they share the deleted rows.
  for (const ref of [...(sheet.model.merges ?? [])]) {
    const merge = decodeMerge(ref as string);
    if (!merge || !moves(merge.top, merge.left) || merge.top < startRow) continue;
    sheet.unMergeCells(merge.top, merge.left, merge.bottom, merge.right);
    if (merge.top > endRow) movedMerges.push(snapshotMergeStyles(sheet, merge));
  }
  const movedCells: {
    row: number;
    col: number;
    value: ExcelJS.CellValue;
    style: Partial<ExcelJS.Style>;
  }[] = [];
  sheet.eachRow({ includeEmpty: true }, (row, rowNumber) => {
    if (rowNumber < startRow) return;
    row.eachCell({ includeEmpty: true }, (cell, col) => {
      // A slave can be inside the block while its master is outside it.
      // Writing the slave would mutate that neighboring master as well.
      if (!moves(rowNumber, col) || outsideMerge(cell)) return;
      if (rowNumber > endRow) {
        movedCells.push({ row: rowNumber - count, col, value: cell.value, style: cell.style });
      }
      cell.value = null;
      cell.style = {};
    });
  });
  // Clear first and restore second; interleaving the two can erase a
  // previously restored cell when the source and target ranges overlap.
  for (const snap of movedCells) {
    const cell = sheet.getRow(snap.row).getCell(snap.col);
    if (outsideMerge(cell)) {
      if (snap.value !== null || Object.keys(snap.style).length > 0) {
        throw xtlError(
          'xl3/block/overlap',
          `Moving a block cell to ${sheet.name}!${cell.address} would overwrite an outside merge`,
        );
      }
      continue;
    }
    cell.value = snap.value;
    cell.style = snap.style;
  }
  for (const merge of movedMerges) {
    mergeWithoutOverwriting(sheet, {
      ...merge,
      top: merge.top - count,
      bottom: merge.bottom - count,
    });
  }
}

/** Keep outside-owned merges at their authored coordinates while a block resizes. */
export function detachOutsideMerges(
  sheet: ExcelJS.Worksheet,
  startRow: number,
  colStart: number,
  colEnd: number,
  movesCell?: (row: number, col: number) => boolean,
): () => void {
  const preserved: DetachedMerge[] = [];
  for (const ref of [...(sheet.model.merges ?? [])]) {
    const merge = decodeMerge(ref as string);
    if (!merge || merge.bottom < startRow) continue;
    if (
      movesCell ? movesCell(merge.top, merge.left) : merge.left >= colStart && merge.left <= colEnd
    )
      continue;
    sheet.unMergeCells(merge.top, merge.left, merge.bottom, merge.right);
    // Capture after unmerging: slaves now carry their inherited row/column
    // styles. Only subsequent changes should prevent restoring this merge.
    preserved.push(snapshotMergeStyles(sheet, merge));
  }
  return () => {
    for (const merge of preserved) {
      mergeWithoutOverwriting(sheet, merge);
    }
  };
}

export interface OutsideCellSnapshot {
  row: number;
  col: number;
  value: ExcelJS.CellValue;
  style: Partial<ExcelJS.Style>;
}

/**
 * ADR-0066: put cells beside a block back on their authored rows after a
 * splice shifted them by `delta`.
 *
 * A merge that moved with the block can now cover an authored address.
 * ExcelJS writes a merge slave's value to its master, so restoring there
 * would replace the merge's own value (#202). A cell with a value is an
 * overlap; an empty styled cell has nothing to keep under the merge.
 */
export function restoreOutsideCells(
  sheet: ExcelJS.Worksheet,
  snapshots: readonly OutsideCellSnapshot[],
  delta: number,
): void {
  for (const snap of snapshots) {
    // Clear the shifted position so the cell doesn't appear twice.
    // Style must be wiped along with the value — leaving the moved
    // borders/fills behind renders a style-only ghost copy of the
    // outside block below the expanded data.
    const shifted = sheet.getRow(snap.row + delta).getCell(snap.col);
    shifted.value = null;
    shifted.style = {};
    const orig = sheet.getRow(snap.row).getCell(snap.col);
    if (orig.isMerged) {
      if (snap.value === null) continue;
      throw xtlError(
        'xl3/block/overlap',
        `Moving the merged range at ${sheet.name}!${orig.master.address} would overwrite outside cell ${orig.address}`,
      );
    }
    orig.value = snap.value;
    if (Object.keys(snap.style).length > 0) orig.style = { ...snap.style };
  }
}

/** Restoring a merge must not discard data rendered or moved into its range. */
function mergeWithoutOverwriting(sheet: ExcelJS.Worksheet, merge: DetachedMerge): void {
  for (let row = merge.top; row <= merge.bottom; row++) {
    for (let col = merge.left; col <= merge.right; col++) {
      const cell = sheet.getCell(row, col);
      const isMaster = row === merge.top && col === merge.left;
      const unchangedStyle =
        isMaster ||
        sameStyle(cell.style, merge.slaveStyles.get(`${row - merge.top},${col - merge.left}`));
      if (cell.isMerged || (!isMaster && cell.value !== null) || !unchangedStyle) {
        throw xtlError(
          'xl3/block/overlap',
          `Restoring a merged range would overwrite ${sheet.name}!${cell.address}`,
        );
      }
    }
  }
  sheet.mergeCells(merge.top, merge.left, merge.bottom, merge.right);
}

/**
 * ADR-0040 § "Extension rule for CF and DV `sqref` ranges" — the
 * post-expansion sweep the rule calls for. ROADMAP gate G5.
 *
 * Call this **after** a data block has been expanded, with the block's
 * span in *template* coordinates (that is what the author's ranges were
 * written against) and the number of rows the expansion added.
 *
 * Why a sweep rather than adjusting ranges inside the splice: measured
 * behavior is that `spliceRowsPreservingMerges` moves cells but leaves
 * both `conditionalFormattings[].ref` and the data-validation model keys
 * exactly where they were. So the sweep sees pristine template
 * coordinates and applies the rule once, with no risk of compounding a
 * shift the splice already made.
 *
 * The two collections need different handling because ExcelJS models
 * them differently:
 *
 * - **CF** is an `sqref` string per rule group, so the rule applies
 *   directly — rewrite `ref` and ExcelJS serializes it verbatim.
 * - **DV** is stored per cell address and coalesced into `sqref` ranges
 *   only at write time. "Extending" one therefore means *replicating* it
 *   onto the rows the expansion added; ExcelJS then merges the run back
 *   into a single `sqref` on its own.
 *
 * Per ADR-0040 § "Error catalog", a range that does not satisfy the
 * containment rule is a silent no-op, never an error.
 *
 * No warning is emitted for a partial overlap, even though
 * `extendSqref` reports one. The ADR makes that warning explicitly
 * optional and non-normative, and the only way to emit it would be a new
 * `XtlWarningCode` member — a change to a type `spec/STABILITY.md`
 * freezes at 1.0. Adding it later is additive; removing it would not be,
 * so the asymmetry says wait until a real template asks for it.
 */
/**
 * The parts of a worksheet this sweep touches. ExcelJS exposes both at
 * runtime — `conditionalFormattings` as an array of `{ ref, rules }` and
 * `dataValidations.model` as an address-keyed map — but its published
 * `.d.ts` declares neither, so they are reached through one narrow cast
 * rather than sprinkling `any` at each use. Both shapes are pinned by
 * `excel-document.test.ts`, which fails if a dependency bump changes
 * them; without that, a silent shape change would turn this sweep into a
 * no-op and only a Stage 2 fixture diff would notice.
 */
interface CfRule {
  type?: string;
  formulae?: unknown[];
}

interface ConditionalFormatting {
  ref?: string;
  rules?: CfRule[];
}

interface RangeCollections {
  conditionalFormattings?: ConditionalFormatting[];
  dataValidations?: { model?: Record<string, unknown> };
}

/** True when any of a rule's formulas is anchored to its range by a relative row. */
function isRowAnchored(formulae: unknown): boolean {
  return (
    Array.isArray(formulae) &&
    formulae.some((f) => typeof f === 'string' && hasRelativeRowReference(f))
  );
}

/**
 * Rule types whose formula the file derives from the first cell of the
 * range, not the author: Excel writes it from the rule's text or period.
 * ExcelJS reads `containsBlanks`, `notContainsBlanks`, `containsErrors` and
 * `notContainsErrors` as `containsText` with that operator.
 */
const DERIVED_FORMULA_TYPES = new Set([
  'containsText',
  'notContainsText',
  'beginsWith',
  'endsWith',
  'timePeriod',
]);

/**
 * True when a rule's formula is the one the file derives from `firstCell`:
 * it names that cell and nothing else. Such a formula means "this cell",
 * so it moves with the range (ADR-0040, third amendment; #145).
 */
function isDerivedRule(rule: CfRule | undefined, firstCell: string | undefined): boolean {
  const formulae = rule?.formulae;
  return (
    firstCell !== undefined &&
    DERIVED_FORMULA_TYPES.has(rule?.type ?? '') &&
    Array.isArray(formulae) &&
    formulae.length > 0 &&
    formulae.every(
      (f) => typeof f === 'string' && reanchorDerivedFormula(f, firstCell, firstCell) !== undefined,
    )
  );
}

/**
 * True when one of the element's rules names a relative row that the
 * author wrote (ADR-0040 rule 6). A formula the file derives from the
 * range's first cell does not count.
 */
function isAnchoredElement(cf: ConditionalFormatting): boolean {
  const firstCell = typeof cf.ref === 'string' ? firstCellOf(cf.ref) : undefined;
  return (
    cf.rules?.some((rule) => !isDerivedRule(rule, firstCell) && isRowAnchored(rule?.formulae)) ??
    false
  );
}

/**
 * Sets the element's range and points each derived formula at the range's
 * new first cell, which is what the file would derive for it.
 */
function setElementRef(cf: ConditionalFormatting, ref: string): void {
  const from = typeof cf.ref === 'string' ? firstCellOf(cf.ref) : undefined;
  const to = firstCellOf(ref);
  if (from !== undefined && to !== undefined && from !== to) {
    for (const rule of cf.rules ?? []) {
      if (!isDerivedRule(rule, from)) continue;
      rule.formulae = rule.formulae!.map((f) => reanchorDerivedFormula(f as string, from, to)!);
    }
  }
  cf.ref = ref;
}

/** True when every cell of one sub-range (`B2`, `$B$2:$C$4`) is in `cols`. */
function insideColumns(subRange: string, cols: { start: number; end: number }): boolean {
  return subRange.split(':').every((endpoint) => {
    const cell = decodeCell(endpoint.replace(/\$/g, '').toUpperCase());
    return cell !== null && cell.col >= cols.start && cell.col <= cols.end;
  });
}

/**
 * The ADR-0040 sweep for a sheet with one block: rows only, as the rule
 * was written. A sheet with several blocks goes through
 * `placeRangesForBlocks`, where the block's columns decide too.
 */
export function extendRangesForExpansion(
  sheet: ExcelJS.Worksheet,
  blockStartRow: number,
  blockEndRow: number,
  delta: number,
): void {
  if (delta <= 0) return;
  const collections = sheet as unknown as RangeCollections;

  // --- Conditional formatting: rewrite `sqref` in place. ---
  const cfs = collections.conditionalFormattings;
  if (Array.isArray(cfs)) {
    for (const cf of cfs) {
      if (!cf || typeof cf.ref !== 'string') continue;
      const { ref, changed } = extendSqref(cf.ref, blockStartRow, blockEndRow, delta);
      if (changed) setElementRef(cf, ref);
    }
  }

  // --- Data validation: replicate onto the added rows. ---
  const dvModel = collections.dataValidations?.model;
  if (dvModel) {
    // Snapshot first: the loop writes new addresses into the same object.
    for (const [address, validation] of Object.entries({ ...dvModel })) {
      const m = /^\$?([A-Z]{1,3})\$?(\d+)$/i.exec(address);
      if (!m) continue; // range-keyed or unparseable — leave it alone
      const col = m[1]!.toUpperCase();
      const row = Number(m[2]);
      for (const target of replicatedRowsFor(row, blockStartRow, blockEndRow, delta)) {
        const key = `${col}${target}`;
        // Never overwrite a validation the template already put there.
        if (dvModel[key] === undefined) {
          dvModel[key] = JSON.parse(JSON.stringify(validation));
        }
      }
    }
  }
}

/** Where one block of a sheet with several blocks ended up. */
export interface BlockPlacement {
  /** The block's rows as the ranges name them: template rows, directive rows gone. */
  templateStartRow: number;
  templateEndRow: number;
  /** The block's column span; `0` for a block without one, which takes every column. */
  colStart: number;
  colEnd: number;
  /** The block's first row in the output, or `null` when it had no record and was removed. */
  startRow: number | null;
  /** Rows the block grew by. */
  delta: number;
}

/**
 * The ADR-0040 sweep for a sheet with several blocks (amendments of
 * 2026-11-20 and 2026-12-14).
 *
 * A range belongs to the block whose template rectangle holds all of it.
 * Blocks side by side share their rows, so the columns decide between
 * them; a range across blocks, beside them, or partly outside one is in no
 * block and stays as authored (rule 1.2, ADR-0036 row 1).
 *
 * A range that belongs to a block goes where the block went: it starts on
 * the block's first output row, grows by the block's growth, and is
 * removed with a block that rendered no record. The earlier per-block
 * sweep compared template coordinates with a block's moved rows, so the
 * range of a block below a grown one stayed on the grown block's cells and
 * was never extended (#124).
 *
 * Runs once, after every block is laid out, and reads every range from
 * its template address. Rewriting ranges block by block would let a range
 * that one block moved land on a later block's template rows and be taken
 * for that block's own.
 *
 * A rule whose formula names a relative row is anchored to the first cell
 * of its range, and formula text is never rewritten (ADR-0046). It is
 * extended where it is when its block did not move, as on a sheet with one
 * block, and is otherwise left exactly as authored. A formula the file
 * derives from the range's first cell (`containsText`, `timePeriod`) is not
 * authored: it moves with the range and names its new first cell (#145).
 */
export function placeRangesForBlocks(
  sheet: ExcelJS.Worksheet,
  placements: readonly BlockPlacement[],
): void {
  const collections = sheet as unknown as RangeCollections;
  const ownerOf = (startRow: number, endRow: number, subRange: string) =>
    placements.find(
      (p) =>
        startRow >= p.templateStartRow &&
        endRow <= p.templateEndRow &&
        (p.colStart === 0 || insideColumns(subRange, { start: p.colStart, end: p.colEnd })),
    );
  /** `null`: the block is gone. `undefined`: leave the range as authored. */
  const shiftOf = (p: BlockPlacement, anchored: boolean): number | null | undefined => {
    if (p.startRow === null) return anchored ? undefined : null;
    const shift = p.startRow - p.templateStartRow;
    return shift !== 0 && anchored ? undefined : shift;
  };

  const cfs = collections.conditionalFormattings;
  if (Array.isArray(cfs)) {
    for (let i = cfs.length - 1; i >= 0; i--) {
      const cf = cfs[i];
      if (!cf || typeof cf.ref !== 'string') continue;
      const anchored = isAnchoredElement(cf);
      const subRanges = parseSqref(cf.ref);
      const parts: string[] = [];
      // Sub-ranges are independent (rule 4), so each finds its own block.
      for (const sub of subRanges) {
        const owner =
          sub.coversAllRows || sub.startRow === undefined || sub.endRow === undefined
            ? undefined
            : ownerOf(sub.startRow, sub.endRow, sub.raw);
        const shift = owner && shiftOf(owner, anchored);
        if (!owner || shift === undefined) {
          parts.push(sub.raw);
        } else if (shift !== null) {
          const { ref } = extendSqref(
            sub.raw,
            owner.templateStartRow,
            owner.templateEndRow,
            owner.delta,
          );
          parts.push(shiftSubRange(ref, shift));
        }
      }
      if (parts.length === 0 && subRanges.length > 0) cfs.splice(i, 1);
      else if (
        parts.length !== subRanges.length ||
        parts.some((part, n) => part !== subRanges[n]!.raw)
      ) {
        setElementRef(cf, parts.join(' '));
      }
    }
  }

  const dvModel = collections.dataValidations?.model;
  if (dvModel) {
    const placed: Record<string, unknown> = {};
    const moving: [string, unknown][] = [];
    // ExcelJS holds one validation per cell, so a validation written as a
    // range across blocks (or a whole column) looks like its cells. True
    // when the validation on `col``row` runs on, cell after cell, past the
    // block's rows onto a cell that is in no block: it reaches past the block.
    const sameAt = (col: string, row: number, text: string) =>
      dvModel[`${col}${row}`] !== undefined && JSON.stringify(dvModel[`${col}${row}`]) === text;
    const reachesPastBlock = (col: string, row: number, p: BlockPlacement, validation: unknown) => {
      const text = JSON.stringify(validation);
      return [-1, 1].some((step) => {
        let r = row + step;
        while (r >= p.templateStartRow && r <= p.templateEndRow && sameAt(col, r, text)) r += step;
        const outside = r < p.templateStartRow || r > p.templateEndRow;
        return outside && sameAt(col, r, text) && !ownerOf(r, r, `${col}${r}`);
      });
    };
    for (const [address, validation] of Object.entries(dvModel)) {
      const m = /^\$?([A-Z]{1,3})\$?(\d+)$/i.exec(address);
      const col = m?.[1]!.toUpperCase();
      const row = Number(m?.[2]);
      const owner = m ? ownerOf(row, row, `${col}${row}`) : undefined;
      const anchored = isRowAnchored((validation as { formulae?: unknown } | null)?.formulae);
      const shift = owner && shiftOf(owner, anchored);
      if (!owner || shift === undefined) {
        placed[address] = validation; // in no block, range-keyed, or row-anchored
      } else if (shift === null) {
        // The block is gone. Its own validation goes with it; one that
        // reaches past it keeps its cell, or the range would have a hole
        // where the cells below moved up.
        if (reachesPastBlock(col!, row, owner, validation)) placed[address] = validation;
      } else {
        moving.push([`${col}${row + shift}`, validation]);
        for (const target of replicatedRowsFor(
          row,
          owner.templateStartRow,
          owner.templateEndRow,
          owner.delta,
        )) {
          moving.push([`${col}${target + shift}`, JSON.parse(JSON.stringify(validation))]);
        }
      }
    }
    // A cell holds one validation, and one that stayed where the template
    // put it keeps its cell, as on a sheet with one block.
    for (const [key, validation] of moving) {
      if (placed[key] === undefined) placed[key] = validation;
    }
    // Swap the contents in place: ExcelJS holds this object.
    for (const key of Object.keys(dvModel)) delete dvModel[key];
    Object.assign(dvModel, placed);
  }
}

/**
 * Directive rows are deleted from the sheet before any block renders. The
 * splice moves cells but not CF / DV coordinates, so without this the
 * ranges stay below the cells they were written for and the ADR-0040
 * sweep, which compares them with the block's rows, no longer finds them
 * inside the block (#124).
 *
 * A rule whose formula names a relative row is left where it is. Its
 * formula is anchored to the range's first cell and is never rewritten
 * (ADR-0046), so moving the range alone would make each cell test the row
 * below it. Leaving it keeps the rule exactly as it behaved before. A
 * formula the file derives from the range's first cell is not authored
 * and moves with the range (#145).
 */
export function removeRowsFromRanges(sheet: ExcelJS.Worksheet, removedRows: number[]): void {
  if (removedRows.length === 0) return;
  const collections = sheet as unknown as RangeCollections;

  const cfs = collections.conditionalFormattings;
  if (Array.isArray(cfs)) {
    for (let i = cfs.length - 1; i >= 0; i--) {
      const cf = cfs[i];
      if (!cf || typeof cf.ref !== 'string') continue;
      if (isAnchoredElement(cf)) continue;
      const ref = removeRowsFromSqref(cf.ref, removedRows);
      if (ref === '') cfs.splice(i, 1);
      else setElementRef(cf, ref);
    }
  }

  const dvModel = collections.dataValidations?.model;
  if (dvModel) {
    const moved: Record<string, unknown> = {};
    const toMove: [string, number, unknown][] = [];
    for (const [address, validation] of Object.entries(dvModel)) {
      const m = /^\$?([A-Z]{1,3})\$?(\d+)$/i.exec(address);
      const anchored = isRowAnchored((validation as { formulae?: unknown } | null)?.formulae);
      if (!m || anchored) {
        moved[address] = validation; // stays: range-keyed, unparseable, or row-anchored
        continue;
      }
      toMove.push([m[1]!.toUpperCase(), Number(m[2]), validation]);
    }
    // Top to bottom, so that an address kept below is seen by the
    // validation under it.
    toMove.sort((a, b) => a[1] - b[1]);
    for (const [col, templateRow, validation] of toMove) {
      const row = rowAfterRemoval(templateRow, removedRows);
      if (row === null) continue; // it sat on a removed row
      // A cell holds one validation, and one that stayed in place keeps
      // its cell. The validation that would move there keeps its template
      // address instead of being dropped; nothing moved onto that address,
      // because everything above it went to a row above it.
      const taken = moved[`${col}${row}`] !== undefined;
      moved[`${col}${taken ? templateRow : row}`] = validation;
    }
    // Swap the contents in place: ExcelJS holds this object.
    for (const key of Object.keys(dvModel)) delete dvModel[key];
    Object.assign(dvModel, moved);
  }
}
