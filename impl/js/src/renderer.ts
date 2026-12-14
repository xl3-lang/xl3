import ExcelJS from 'exceljs';
import { FormulaAdjustment } from './formula-adjustment.js';
import type {
  ParsedTemplate,
  Row,
  GroupKey,
  SheetGroup,
  SheetTemplate,
  DataBlock,
  OutputFile,
  XtlWarning,
} from './types.js';
import { normalizeTemplate } from './normalizer.js';
import { normalizeFiniteValue } from './value-validity.js';
import { evalCell, evalCellAt } from './template-eval.js';
import { applyDirectives } from './data-transform.js';
import {
  buildEqualityIndex,
  canonicalString,
  isEmpty,
  isErrorCellMarker,
  isHyperlinkMarker,
} from './functions.js';
import { xtlError } from './error-codes.js';
import { configReadValues } from './parser.js';
import type { FileGroup } from './grouper.js';
import { partitionByGroupKeys, planEmissionEvents } from './grouper.js';
import type { SourceData } from './reader.js';
import {
  ExcelJsWorkbookDocument,
  deleteBlockRows,
  deleteEmptyBlockRows,
  detachOutsideMerges,
  extendRangesForExpansion,
  placeRangesForBlocks,
  removeRowsFromRanges,
  sanitizeFilename,
  sanitizeSheetName,
  type WorkbookDocument,
} from './excel-document.js';

const VAR_PATTERN = /\{\{.*?\}\}/;

/** Extract string from any ExcelJS cell value (handles richText objects). */
function cellString(value: ExcelJS.CellValue): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'object' && 'richText' in value) {
    return (value as { richText: { text: string }[] }).richText.map((r) => r.text).join('');
  }
  return String(value);
}

/**
 * Normalize ExcelJS shared-formula cell values to standalone form before
 * cloning across `@repeat` expansion.
 *
 * OOXML shared formulas have ONE owner cell that declares
 * `<f t="shared" ref="A1:B5" si="0">...</f>` and other cells in the range
 * carry only `<f t="shared" si="0"/>` slaves. ExcelJS exposes these as
 * `{ formula, ref, shareType: 'shared' }` (owner) and
 * `{ sharedFormula: '<ownerAddr>' }` (slave).
 *
 * If `renderDataRows` clones a shared-formula OWNER cell to N expanded
 * rows verbatim, the output ends up with N "owners" all claiming the same
 * `ref` — Excel sees this as corrupt OOXML and either drops the cells or
 * surfaces a repair dialog (issue #46 — silent data loss in real templates).
 *
 * Normalization:
 *   - owner `{ formula, ref, shareType: 'shared' }`  →  `{ formula }`
 *   - slave `{ sharedFormula: 'Q4' }`               →  `{ formula: <Q4's formula text> }`
 *   - everything else passes through unchanged.
 *
 * The dropped `ref`/`shareType`/slave-pointer metadata is benign: Excel
 * accepts standalone `<f>` cells just fine. Authors who want one shared-
 * formula spanning the whole expanded range should put the formula in a
 * footer cell below the data block, not inside it.
 */
function unshareFormula(value: ExcelJS.CellValue, sheet: ExcelJS.Worksheet): ExcelJS.CellValue {
  if (value === null || value === undefined || typeof value !== 'object') return value;
  const v = value as unknown as Record<string, unknown>;
  if (v.shareType === 'shared' && typeof v.formula === 'string') {
    return { formula: v.formula } as ExcelJS.CellValue;
  }
  if (typeof v.sharedFormula === 'string') {
    // Resolve to the owner's formula text.
    try {
      const ownerCell = sheet.getCell(v.sharedFormula);
      const ownerValue = ownerCell.value as unknown as Record<string, unknown> | null | undefined;
      if (ownerValue && typeof ownerValue === 'object' && typeof ownerValue.formula === 'string') {
        return { formula: ownerValue.formula } as ExcelJS.CellValue;
      }
    } catch {
      // Fall through — owner lookup failed (corrupt template). Drop the
      // shared pointer; cell becomes empty rather than corrupting output.
    }
    return null;
  }
  return value;
}

/** One sheet a file group produces (see `Renderer.planSheets`). */
export interface PlannedSheet {
  st: SheetTemplate;
  sg: SheetGroup;
  /** Final sheet name, sanitized. */
  name: string;
  /** True for a group sheet cloned from its template sheet. */
  clone: boolean;
}

export class Renderer {
  private parsed: ParsedTemplate;
  private columns: Set<string>;
  private listSheets: Record<string, string[]>;
  private sources: Record<string, SourceData>;
  private configValues: Record<string, string>;

  constructor(
    parsed: ParsedTemplate,
    columns: Set<string>,
    sources: Record<string, SourceData> = {},
  ) {
    this.parsed = parsed;
    this.columns = columns;
    this.listSheets = parsed.listSheets;
    this.sources = sources;
    this.configValues = configReadValues(parsed.meta, parsed.configVars);
  }

  /** Generate a preview-safe filename for a file group (no full render). */
  previewFilename(fileGroup: FileGroup): string {
    return this.renderFilenameDetail(fileGroup.key, fileGroup).filename;
  }

  /** Generate preview warnings for a file group. */
  previewFilenameWarnings(fileGroup: FileGroup): XtlWarning[] {
    return this.renderFilenameDetail(fileGroup.key, fileGroup).warnings;
  }

  /**
   * The sheets a file group produces, in output order, with their final
   * names. `renderFile` renders exactly this list and `preview()` lists
   * it, so the two cannot disagree on which sheets exist (ADR-0080).
   */
  planSheets(fileGroup: FileGroup): PlannedSheet[] {
    // Names the output workbook already holds before any group sheet is
    // added: every template sheet except the reserved ones, hidden
    // pass-through sheets included. Excel compares sheet names without
    // case, so `seoul` and `Seoul` collide; the later one is skipped
    // (ADR-0021 § "Sheet-name collisions").
    const taken = new Set(
      this.parsed.workbook.worksheets
        .filter((ws) => !/^__[a-z]+__$/.test(ws.name))
        .map((ws) => ws.name.toLowerCase()),
    );
    const planned: PlannedSheet[] = [];

    for (const st of this.parsed.sheetTemplates) {
      const matchingGroups = findSheetGroups(fileGroup.sheetGroups, st);
      if (st.groupKeys.length === 0) {
        // ADR-0080: a sheet with a static name renders once, even when
        // its blocks have no rows; the static cells still evaluate.
        if (matchingGroups[0]) {
          planned.push({ st, sg: matchingGroups[0], name: st.originalName, clone: false });
        }
        continue;
      }
      for (const sg of matchingGroups) {
        // ADR-0080: omit a group sheet when every block is empty after
        // its directives, whether a filter, a join, or @top emptied it.
        if (!this.hasSheetRows(st, sg.rows)) continue;
        const name = sanitizeSheetName(
          this.renderString(st.originalName, mergeContexts(fileGroup.key, sg.key)),
        );
        // Several templates can share a group key and render one name.
        if (taken.has(name.toLowerCase())) continue;
        taken.add(name.toLowerCase());
        planned.push({ st, sg, name, clone: true });
      }
    }
    return planned;
  }

  /**
   * The rows each data block of a sheet renders, in `st.blocks` order —
   * the one pipeline that rendering, sheet omission, and preview share.
   * A sheet without a data block yields a single entry: its group rows
   * after the sheet's directives.
   */
  sheetBlockRows(st: SheetTemplate, groupRows: Row[]): Row[][] {
    // Mirrors the dispatch in `renderSheet`: one down block (or none)
    // uses the sheet's directives; the block renderer uses each block's.
    if (st.blocks.length <= 1 && !st.blocks.some((b) => b.direction === 'right')) {
      return [this.rowsForBlock(st.blocks[0], groupRows, st.directives)];
    }
    return st.blocks.map((block) => this.rowsForBlock(block, groupRows, block.directives));
  }

  /**
   * ADR-0080: a sheet named by a group key renders only when at least
   * one of its blocks keeps a row after every directive. A sheet with a
   * static name is never omitted.
   */
  hasSheetRows(st: SheetTemplate, groupRows: Row[]): boolean {
    return this.sheetBlockRows(st, groupRows).some((rows) => rows.length > 0);
  }

  private rowsForBlock(
    block: DataBlock | undefined,
    groupRows: Row[],
    directives: SheetTemplate['directives'],
  ): Row[] {
    const activeSource = block?.source ?? 'default';
    const rows = activeSource === 'default' ? groupRows : (this.sources[activeSource]?.rows ?? []);
    // Joining precedes filter/sort/top: unmatched rows must not consume
    // the top-N budget. Keep preview and rendering on the same pipeline.
    return applyDirectives(this.applyJoin(rows, block), directives, this.listSheets);
  }

  /**
   * Render one file group. Returns `null` when no sheet template
   * produced a sheet (ADR-0080): a workbook needs at least one sheet,
   * so the file is skipped rather than written empty.
   */
  async renderFile(fileGroup: FileGroup): Promise<OutputFile | null> {
    const plan = this.planSheets(fileGroup);
    if (plan.length === 0) return null;

    const document = await ExcelJsWorkbookDocument.fromTemplate(this.parsed.workbook);
    document.removeAuxiliarySheets();

    for (const { st, sg, name, clone } of plan) {
      const sheet = clone
        ? document.cloneWorksheet(st.originalName, name)
        : document.getWorksheet(name);
      if (sheet) this.renderSheet(document, sheet, st, sg, fileGroup.key);
    }

    // Delete template sheets used for dynamic generation
    for (const st of this.parsed.sheetTemplates) {
      if (st.groupKeys.length > 0) document.removeWorksheet(st.originalName);
    }

    const filenameInfo = this.renderFilenameDetail(fileGroup.key, fileGroup);
    const outBuf = await document.writeBuffer();

    return {
      filename: filenameInfo.filename,
      // JSZip's `uint8array` output is backed by an ordinary ArrayBuffer,
      // which keeps the public value directly usable as a browser BlobPart.
      data: outBuf as Uint8Array & { readonly buffer: ArrayBuffer },
      warnings: filenameInfo.warnings,
    };
  }

  private renderSheet(
    document: WorkbookDocument,
    sheet: ExcelJS.Worksheet,
    st: SheetTemplate,
    sg: SheetGroup,
    fileKey: GroupKey,
  ) {
    const formulas =
      this.parsed.meta.formula_mode === 'adjust' ? new FormulaAdjustment(sheet, st) : undefined;
    // 0. Remove directive rows (iterate in reverse to keep indices
    // stable). ADR-0067: with multi-directive rows now possible (e.g.,
    // two `@block` directives side-by-side at row 1), the same row
    // number may appear multiple times in `st.directiveRows`. Dedupe
    // before splicing so each row is removed exactly once.
    const uniqueDirectiveRows = Array.from(new Set(st.directiveRows));
    const sortedDirectiveRows = [...uniqueDirectiveRows].sort((a, b) => b - a);
    for (const rowNum of sortedDirectiveRows) {
      document.spliceRowsPreservingMerges(sheet, rowNum, 1);
    }
    // #124: the splice moves cells, not CF / DV coordinates. Move those too,
    // so they stay on the cells they were written for.
    removeRowsFromRanges(sheet, uniqueDirectiveRows);

    // Adjust row positions after directive row removal
    const adjustRow = (row: number) => {
      if (row === 0) return 0;
      const removed = uniqueDirectiveRows.filter((r) => r < row).length;
      return row - removed;
    };

    // Same rows that decided whether this sheet renders (ADR-0080).
    const blockRows = this.sheetBlockRows(st, sg.rows);

    // ADR-0067/0068: multi-block path. Route to the per-block renderer
    // when either (a) any block is `@repeat right` horizontal, or
    // (b) the sheet has 2+ blocks (Phase 2 explicit multi-block mode).
    // The legacy single-down-block fast path applies only when there's
    // exactly one block and it's vertical.
    const hasRightBlocks = st.blocks.some((b) => b.direction === 'right');
    const multiBlock = st.blocks.length > 1;

    if (hasRightBlocks || multiBlock) {
      // Block-based rendering
      const adjustedBlocks = st.blocks.map((b) => ({
        ...b,
        startRow: adjustRow(b.startRow),
        endRow: adjustRow(b.endRow),
        directiveRows: [],
      }));

      // Evaluate static cells in template coordinates, before block expansion
      // moves footers or produces data that itself contains {{...}} text.
      const allFilteredRows = applyDirectives(
        sg.rows,
        st.directives.filter((d) => d.kind !== 'repeat'),
        this.listSheets,
      );
      const finalStaticCtx = this.buildStaticContext(fileKey, { ...sg, rows: allFilteredRows });
      sheet.eachRow({ includeEmpty: false }, (row, rowNumber) => {
        row.eachCell({ includeEmpty: false }, (cell, colNumber) => {
          // A slave outside a block can still belong to a data cell inside it.
          // Evaluate only masters so the slave cannot overwrite its context.
          if (cell.isMerged && cell.master.address !== cell.address) return;
          if (
            adjustedBlocks.some(
              (b) =>
                rowNumber >= b.startRow &&
                rowNumber <= b.endRow &&
                colNumber >= b.templateColStart &&
                colNumber <= b.templateColEnd,
            )
          )
            return;
          const val = cellString(cell.value);
          if (VAR_PATTERN.test(val)) {
            const normalized = normalizeTemplate(val, this.columns);
            cell.value = renderCellValue(
              normalized,
              evalCellAt(sheet.name, cell.address, normalized, finalStaticCtx),
              cell.style,
            );
          }
        });
      });

      // Declaration order does not define layout. Process from top to bottom,
      // retaining each block's own filtered rows when declarations are reversed.
      const renderBlocks = adjustedBlocks
        .map((block, index) => ({ block, rows: blockRows[index]! }))
        .sort((a, b) => a.block.startRow - b.block.startRow);
      const emptyBlocks = renderBlocks.filter(
        ({ block, rows }) => block.direction !== 'right' && rows.length === 0,
      );
      const deleteTogether = emptyBlocks.length > 1;

      // Keep the authored dependency graph even while block coordinates move.
      // An empty block still owns the columns that connect its predecessors to
      // its successors and footer. It must not disappear from that graph.
      const collectMovingBlocks = (block: DataBlock, index: number) => {
        const moving = [block];
        for (const { block: later } of renderBlocks.slice(index + 1)) {
          if (
            moving.some(
              (prior) =>
                prior.endRow < later.startRow &&
                prior.templateColEnd >= later.templateColStart &&
                later.templateColEnd >= prior.templateColStart,
            )
          )
            moving.push(later);
        }
        return moving;
      };
      const movingByBlock = new Map(
        deleteTogether
          ? renderBlocks.map(({ block }, index) => [block, collectMovingBlocks(block, index)])
          : [],
      );
      const renderedHeights = new Map<DataBlock, number>();
      // #124: CF / DV ranges keep their template addresses while the blocks
      // move. Note where each block was and where it ends up; the ranges are
      // placed once, after the layout is final.
      const templateRows = new Map(
        adjustedBlocks.map((b) => [b, { start: b.startRow, end: b.endRow }]),
      );
      const placed = new Map<DataBlock, { startRow: number | null; delta: number }>();

      for (const [index, { block, rows: filteredRows }] of renderBlocks.entries()) {
        // Expand surviving blocks before planning any deletions. Otherwise a
        // temporary upward move can hit a side cell that a preceding expansion
        // would have kept clear. All empty regions are removed together below.
        if (deleteTogether && block.direction !== 'right' && filteredRows.length === 0) continue;
        const staticCtx = this.buildStaticContext(
          fileKey,
          { ...sg, rows: filteredRows },
          block.source,
        );

        if (block.direction === 'right') {
          this.renderDataCols(sheet, block, filteredRows, staticCtx, 0);
          placed.set(block, { startRow: block.startRow, delta: 0 });
        } else {
          // A partially overlapping downstream block must move as a rectangle:
          // preserving its other columns in place would split its template.
          // The same ownership extends to its column footers. Disjoint columns,
          // and side cells above the downstream block, remain stationary.
          const movingBlocks = movingByBlock.get(block) ?? collectMovingBlocks(block, index);
          const movesCell = (row: number, col: number) =>
            movingBlocks.some(
              (owner) =>
                (owner === block || row >= owner.startRow) &&
                col >= owner.templateColStart &&
                col <= owner.templateColEnd,
            );
          let delta = 0;
          if (filteredRows.length === 0) {
            if (block.startRow > 0) {
              deleteBlockRows(sheet, block, movesCell);
              delta = -(block.endRow - block.startRow + 1);
              placed.set(block, { startRow: null, delta: 0 });
            }
          } else {
            const asSt: SheetTemplate = {
              ...st,
              dataStartRow: block.startRow,
              dataEndRow: block.endRow,
              directiveRows: [],
            };
            delta = this.renderDataRows(
              document,
              sheet,
              asSt,
              filteredRows,
              block.source,
              block,
              movesCell,
              deleteTogether,
            );
            renderedHeights.set(block, block.endRow - block.startRow + 1 + delta);
            placed.set(block, { startRow: block.startRow, delta });
          }
          for (const later of movingBlocks.slice(1)) {
            later.startRow += delta;
            later.endRow += delta;
          }
        }
      }
      let finalRow: ((row: number, col: number) => number | null) | undefined;
      if (deleteTogether) {
        for (const { block } of emptyBlocks) placed.set(block, { startRow: null, delta: 0 });
        finalRow = deleteEmptyBlockRows(
          sheet,
          emptyBlocks.map(({ block }) => ({ block, movingBlocks: movingByBlock.get(block)! })),
          renderBlocks
            .filter(({ rows }) => rows.length > 0)
            .map(({ block }) => ({
              ...block,
              endRow:
                block.startRow +
                (renderedHeights.get(block) ?? block.endRow - block.startRow + 1) -
                1,
            })),
        );
      }
      if (multiBlock) {
        placeRangesForBlocks(
          sheet,
          adjustedBlocks.flatMap((block) => {
            const at = placed.get(block);
            if (!at) return [];
            const template = templateRows.get(block)!;
            const startRow =
              at.startRow === null
                ? null
                : (finalRow?.(at.startRow, block.templateColStart) ?? at.startRow);
            return [
              {
                templateStartRow: template.start,
                templateEndRow: template.end,
                colStart: block.templateColStart,
                colEnd: block.templateColEnd,
                startRow,
                delta: at.delta,
              },
            ];
          }),
        );
      }
    } else {
      // The declared block owns its full rectangle, including rows without
      // markers. The legacy fields describe only the inferred marker span.
      const downBlock = st.blocks.find((b) => b.direction === 'down');
      const adjustedStartRow = adjustRow(downBlock?.startRow ?? st.dataStartRow);
      const adjustedEndRow = adjustRow(downBlock?.endRow ?? st.dataEndRow);

      const adjustedSt: SheetTemplate = {
        ...st,
        dataStartRow: adjustedStartRow,
        dataEndRow: adjustedEndRow,
        directiveRows: [],
      };

      // ADR-0012: pick the active source from the (single) down block;
      // legacy templates default to `default`.
      const activeSource = downBlock?.source ?? 'default';
      const filteredRows = blockRows[0]!;
      const staticCtx = this.buildStaticContext(
        fileKey,
        { ...sg, rows: filteredRows },
        activeSource,
      );

      // Outside-column cells remain static even beside a multi-row block.
      const colStart = downBlock?.templateColStart ?? 0;
      const colEnd = downBlock?.templateColEnd ?? 0;
      const hasColScope = colStart > 0 && colEnd > 0;
      sheet.eachRow({ includeEmpty: false }, (row, rowNumber) => {
        row.eachCell({ includeEmpty: false }, (cell, colNumber) => {
          if (cell.isMerged && cell.master.address !== cell.address) return;
          if (
            adjustedStartRow > 0 &&
            rowNumber >= adjustedStartRow &&
            rowNumber <= adjustedEndRow &&
            (!hasColScope || (colNumber >= colStart && colNumber <= colEnd))
          ) {
            return;
          }
          const val = cellString(cell.value);
          if (VAR_PATTERN.test(val)) {
            const normalized = normalizeTemplate(val, this.columns);
            cell.value = renderCellValue(
              normalized,
              evalCellAt(sheet.name, cell.address, normalized, staticCtx),
              cell.style,
            );
          }
        });
      });

      // Render data rows
      if (adjustedSt.dataStartRow === 0 || filteredRows.length === 0) {
        if (adjustedSt.dataStartRow > 0 && downBlock) {
          deleteBlockRows(sheet, {
            ...downBlock,
            startRow: adjustedStartRow,
            endRow: adjustedEndRow,
          });
        }
        formulas?.apply(sheet, 0);
        return;
      }

      this.renderDataRows(document, sheet, adjustedSt, filteredRows, activeSource, downBlock);
      formulas?.apply(sheet, filteredRows.length);
    }
  }

  private renderDataRows(
    document: WorkbookDocument,
    sheet: ExcelJS.Worksheet,
    st: SheetTemplate,
    dataRows: Row[],
    activeSource = 'default',
    block?: DataBlock,
    movesCell?: (row: number, col: number) => boolean,
    includeStyledOutside = false,
  ): number {
    // ADR-0038 dispatch: a block carrying a `@group` directive or
    // any @subtotal rows takes the grouped emission path.
    const groupDir = block?.directives.find((d) => d.kind === 'group');
    const subtotalOffsets = block?.subtotalRowOffsets ?? [];
    if (groupDir && groupDir.kind === 'group') {
      return this.renderGroupedDataRows(
        document,
        sheet,
        st,
        dataRows,
        activeSource,
        groupDir.keys,
        subtotalOffsets,
        block,
        movesCell,
        includeStyledOutside,
      );
    }
    if (subtotalOffsets.length > 0) {
      throw xtlError('xl3/subtotal/outside-group', '@subtotal requires an active @group directive');
    }
    const templateRowCount = st.dataEndRow - st.dataStartRow + 1;

    // ADR-0066: column-scoped data block. The block's col-range is
    // [colStart..colEnd] (computed by the parser from `[col]` cell
    // positions). Cells outside this range are *outside cells* and
    // MUST stay at their original row positions across expansion —
    // they are not cloned per record, and they do not shift with the
    // splice's row insertion.
    const colStart = block?.templateColStart ?? 0;
    const colEnd = block?.templateColEnd ?? 0;
    const hasColScope = colStart > 0 && colEnd > 0;
    const isInsideCol = (c: number) => !hasColScope || (c >= colStart && c <= colEnd);
    const movesWithBlock = movesCell ?? ((_row: number, col: number) => isInsideCol(col));

    // 1. Read all template rows in the block (including empty styled cells and heights)
    // ADR-0046: keep `rawValue` alongside the stringified `template` so non-{{
    // template cells (formulas, rich text, dates) can be re-emitted as the
    // original CellValue object rather than the stringified form (which would
    // turn `{ formula: 'B2*2' }` into the literal `"[object Object]"`).
    const templateRows: {
      height: number;
      // ADR-0040: outline level is a per-row property, replicated onto every
      // row the block produces. Captured here because the write loop below is
      // the only place those rows get their properties.
      outlineLevel?: number;
      cells: Map<
        number,
        { template: string; rawValue: ExcelJS.CellValue; style: Partial<ExcelJS.Style> }
      >;
    }[] = [];

    for (let i = 0; i < templateRowCount; i++) {
      const row = sheet.getRow(st.dataStartRow + i);
      const cells = new Map<
        number,
        { template: string; rawValue: ExcelJS.CellValue; style: Partial<ExcelJS.Style> }
      >();

      row.eachCell({ includeEmpty: true }, (cell, colNumber) => {
        // ADR-0066: only capture cells inside the block's col-range.
        // Outside cells are preserved naturally (we don't touch them).
        if (!isInsideCol(colNumber)) return;
        if (cell.isMerged && !isInsideCol(Number(cell.master.col))) return;
        const val = cellString(cell.value);
        const style = cell.style;
        // Only track if it has a value or a non-empty style
        if (val || (style && Object.keys(style).length > 0)) {
          // Issue #46: normalize shared formulas before cloning so each
          // expanded row gets a standalone `{formula}` instead of N
          // duplicate "owners" of the same OOXML shared range.
          const rawValue = unshareFormula(cell.value, sheet);
          cells.set(colNumber, { template: val, rawValue, style: style || {} });
        }
      });
      templateRows.push({ height: row.height, outlineLevel: row.outlineLevel, cells });
    }

    // 2. Snapshot outside-block cells from rows AT OR BELOW the block's
    // last template row — these would be shifted by the splice and must
    // be restored at their original row positions afterwards (ADR-0066).
    const totalTargetRows = dataRows.length * templateRowCount;
    const insertCount = Math.max(0, totalTargetRows - templateRowCount);
    const insertPoint = st.dataStartRow + templateRowCount;
    const restoreOutsideMerges =
      hasColScope && insertCount > 0
        ? detachOutsideMerges(sheet, st.dataStartRow, colStart, colEnd, movesWithBlock)
        : undefined;

    type OutsideCellSnap = {
      row: number;
      col: number;
      value: ExcelJS.CellValue;
      style: Partial<ExcelJS.Style>;
      height?: number;
    };
    const outsideSnapshots: OutsideCellSnap[] = [];

    if (hasColScope && insertCount > 0) {
      // ADR-0066: snapshot outside-block cells so they can be restored
      // to their original row positions after the splice shifts them.
      //
      // Merge-slave handling: if a cell is part of a merged region
      // whose master sits inside the block's col-range, the merge
      // (and the slave's identity) follows the master via
      // `spliceRowsPreservingMerges`. Snapshotting and restoring such
      // slaves would corrupt the merge by putting a stray value at
      // the original row while the merge structure moved with the
      // master. Skip merge-slaves whose master is inside the block.
      sheet.eachRow({ includeEmpty: includeStyledOutside }, (row, r) => {
        if (r < insertPoint) return;
        row.eachCell({ includeEmpty: includeStyledOutside }, (cell, colNumber) => {
          if (movesWithBlock(r, colNumber)) return;
          if (cell.value === null && Object.keys(cell.style).length === 0) return;
          // Skip merge-slaves whose master is inside the block's
          // col-range — they follow the master via the merge
          // preservation pass.
          if (cell.isMerged && movesWithBlock(Number(cell.master.row), Number(cell.master.col)))
            return;
          outsideSnapshots.push({
            row: r,
            col: colNumber,
            value: cell.value,
            style: cell.style ? { ...cell.style } : {},
            height: row.height,
          });
        });
      });
    }

    // 3. Insert rows for data
    if (insertCount > 0) {
      document.spliceRowsPreservingMerges(sheet, insertPoint, 0, Array(insertCount).fill([]));
    }

    // 4. Render each data record (inside-col cells only; outside cols
    // are intentionally untouched per ADR-0066)
    const reservedCtx = { ...this.reservedSheetCtx(), __activeSource__: activeSource };
    for (let i = 0; i < dataRows.length; i++) {
      const rowData = { ...reservedCtx, ...dataRows[i], __rownum: i + 1, Rows: dataRows };

      // A data record might span multiple template rows
      for (let j = 0; j < templateRowCount; j++) {
        const targetRowNum = st.dataStartRow + i * templateRowCount + j;
        const targetRow = sheet.getRow(targetRowNum);
        const templateRowInfo = templateRows[j];

        // Copy row height
        if (templateRowInfo.height) {
          targetRow.height = templateRowInfo.height;
        }
        // ADR-0040 § "Outline level": each produced row takes the template
        // row's level. Assigned unconditionally so a level-0 template row
        // clears whatever the splice left on a reused row object.
        targetRow.outlineLevel = templateRowInfo.outlineLevel ?? 0;

        for (const [colNumber, { template, rawValue, style }] of templateRowInfo.cells) {
          const cell = targetRow.getCell(colNumber);

          // Copy style before writing the value so the template's intended
          // number/date/text format can guide type coercion.
          if (style && Object.keys(style).length > 0) {
            cell.style = { ...style };
          }

          if (VAR_PATTERN.test(template)) {
            const normalized = normalizeTemplate(template, this.columns);
            cell.value = renderCellValue(
              normalized,
              evalCellAt(sheet.name, cell.address, normalized, rowData),
              style,
            );
          } else if (template) {
            // ADR-0046: re-emit the ORIGINAL CellValue (preserves
            // `{ formula, result }` shape, rich-text, Date objects) so
            // formula cells inside a `@repeat` block survive cloning.
            cell.value = rawValue;
          }
        }

        targetRow.commit();
      }
    }

    // 5. ADR-0066: restore outside-block cells to their ORIGINAL row
    // positions. The splice shifted them down by `insertCount`; clear
    // the shifted cells and rewrite them at the snapshot's original row.
    // (Step 6 — the ADR-0040 range sweep — runs after this block.)
    if (outsideSnapshots.length > 0) {
      for (const snap of outsideSnapshots) {
        // Clear the shifted position so the cell doesn't appear twice.
        // Style must be wiped along with the value — leaving the moved
        // borders/fills behind renders a style-only ghost copy of the
        // outside block below the expanded data.
        const shifted = sheet.getRow(snap.row + insertCount).getCell(snap.col);
        shifted.value = null;
        shifted.style = {};
        // Restore at the original position
        const orig = sheet.getRow(snap.row).getCell(snap.col);
        orig.value = snap.value;
        if (snap.style && Object.keys(snap.style).length > 0) {
          orig.style = { ...snap.style };
        }
      }
    }

    restoreOutsideMerges?.();

    // 6. ADR-0040 (ROADMAP G5): stretch conditional-formatting and
    // data-validation ranges authored against the block's template rows.
    // Runs last, and reads template coordinates directly: the splice
    // moves cells but leaves both collections addressed as authored, so
    // there is no shift to compensate for here.
    // With several blocks on the sheet a block may itself have moved, so
    // `renderSheet` places the ranges of all of them once the layout is
    // final (`placeRangesForBlocks`).
    if (st.blocks.length <= 1) {
      extendRangesForExpansion(sheet, st.dataStartRow, st.dataEndRow, insertCount);
    }
    return insertCount;
  }

  /**
   * ADR-0038: render a data block with `@group` keys and interleaved
   * `@subtotal` rows. Group order is post-filter / post-sort encounter
   * order (`partitionByGroupKeys`); subtotal rows emit at each group
   * boundary at the level inferred from their source-row order
   * (topmost @subtotal → innermost level → first at every boundary).
   */
  private renderGroupedDataRows(
    document: WorkbookDocument,
    sheet: ExcelJS.Worksheet,
    st: SheetTemplate,
    dataRows: Row[],
    activeSource: string,
    groupKeys: string[],
    subtotalOffsets: number[],
    block?: DataBlock,
    movesCell?: (row: number, col: number) => boolean,
    includeStyledOutside = false,
  ): number {
    const templateRowCount = st.dataEndRow - st.dataStartRow + 1;

    if (subtotalOffsets.length > groupKeys.length) {
      throw xtlError(
        'xl3/subtotal/outside-group',
        `@subtotal at row ${st.dataStartRow + subtotalOffsets[subtotalOffsets.length - 1]!} has no matching @group level`,
      );
    }

    // ADR-0066: column-scoped capture, same rule as renderDataRows.
    const colStart = block?.templateColStart ?? 0;
    const colEnd = block?.templateColEnd ?? 0;
    const hasColScope = colStart > 0 && colEnd > 0;
    const isInsideCol = (c: number) => !hasColScope || (c >= colStart && c <= colEnd);
    const movesWithBlock = movesCell ?? ((_row: number, col: number) => isInsideCol(col));

    // 1. Read template rows (same shape as renderDataRows so subtotal
    //    rows retain their formatting / merges / static text).
    const templateRows: {
      height: number;
      // ADR-0040: outline level is a per-row property, replicated onto every
      // row the block produces. Captured here because the write loop below is
      // the only place those rows get their properties.
      outlineLevel?: number;
      cells: Map<
        number,
        { template: string; rawValue: ExcelJS.CellValue; style: Partial<ExcelJS.Style> }
      >;
    }[] = [];
    for (let i = 0; i < templateRowCount; i++) {
      const row = sheet.getRow(st.dataStartRow + i);
      const cells = new Map<
        number,
        { template: string; rawValue: ExcelJS.CellValue; style: Partial<ExcelJS.Style> }
      >();
      row.eachCell({ includeEmpty: true }, (cell, colNumber) => {
        if (!isInsideCol(colNumber)) return;
        if (cell.isMerged && !isInsideCol(Number(cell.master.col))) return;
        const val = cellString(cell.value);
        const style = cell.style;
        if (val || (style && Object.keys(style).length > 0)) {
          // Issue #46: see unshareFormula docstring above. Same normalization
          // applies to the grouped path so subtotal rows don't duplicate
          // shared-formula owners either.
          const rawValue = unshareFormula(cell.value, sheet);
          cells.set(colNumber, { template: val, rawValue, style: style || {} });
        }
      });
      templateRows.push({ height: row.height, outlineLevel: row.outlineLevel, cells });
    }

    // 2. Split template-row indices into data rows vs subtotal rows.
    const subtotalSet = new Set(subtotalOffsets);
    const dataRowOffsets: number[] = [];
    for (let i = 0; i < templateRowCount; i++) {
      if (!subtotalSet.has(i)) dataRowOffsets.push(i);
    }
    if (dataRowOffsets.length === 0) {
      // Degenerate: only subtotal rows in the block. Remove the
      // template rows and stop — there is no per-row content to clone.
      document.spliceRowsPreservingMerges(sheet, st.dataStartRow, templateRowCount);
      return -templateRowCount;
    }

    // 3. Partition + plan emission.
    const groupTree = partitionByGroupKeys(dataRows, groupKeys);
    const events = planEmissionEvents(groupTree, groupKeys.length);

    // 4. Compute total output rows so we can size the splice.
    let totalOutputRows = 0;
    for (const ev of events) {
      if (ev.kind === 'data') totalOutputRows += dataRowOffsets.length;
      else if (ev.level - 1 < subtotalOffsets.length) totalOutputRows += 1;
    }

    // Empty source after filter/sort: drop the block entirely.
    if (totalOutputRows === 0) {
      document.spliceRowsPreservingMerges(sheet, st.dataStartRow, templateRowCount);
      return -templateRowCount;
    }

    // ADR-0066: snapshot outside-block cells before splice (same as
    // renderDataRows). Outside cells in rows ≥ first-shift-point will be
    // shifted by the splice; we restore them to their original rows.
    type OutsideCellSnap = {
      row: number;
      col: number;
      value: ExcelJS.CellValue;
      style: Partial<ExcelJS.Style>;
    };
    const outsideSnapshots: OutsideCellSnap[] = [];
    const insertDelta = totalOutputRows - templateRowCount; // can be ±
    const restoreOutsideMerges =
      hasColScope && insertDelta !== 0
        ? detachOutsideMerges(sheet, st.dataStartRow, colStart, colEnd, movesWithBlock)
        : undefined;

    if (hasColScope && insertDelta !== 0) {
      const firstShiftRow =
        totalOutputRows > templateRowCount
          ? st.dataStartRow + templateRowCount // splice insert
          : st.dataStartRow + totalOutputRows; // splice delete
      // See renderDataRows for why eachRow + row-number gate is used
      // instead of `actualRowCount` (sparse-row coverage).
      sheet.eachRow({ includeEmpty: includeStyledOutside }, (row, r) => {
        if (r < firstShiftRow) return;
        row.eachCell({ includeEmpty: includeStyledOutside }, (cell, colNumber) => {
          if (movesWithBlock(r, colNumber)) return;
          if (cell.value === null && Object.keys(cell.style).length === 0) return;
          // A slave follows its moving master. Clearing its shifted address
          // during outside restoration would erase that master's footer value.
          if (cell.isMerged && movesWithBlock(Number(cell.master.row), Number(cell.master.col)))
            return;
          outsideSnapshots.push({
            row: r,
            col: colNumber,
            value: cell.value,
            style: cell.style ? { ...cell.style } : {},
          });
        });
      });
    }

    // 5. Resize the block.
    if (totalOutputRows > templateRowCount) {
      const insertCount = totalOutputRows - templateRowCount;
      document.spliceRowsPreservingMerges(
        sheet,
        st.dataStartRow + templateRowCount,
        0,
        Array(insertCount).fill([]),
      );
    } else if (totalOutputRows < templateRowCount) {
      const deleteCount = templateRowCount - totalOutputRows;
      document.spliceRowsPreservingMerges(sheet, st.dataStartRow + totalOutputRows, deleteCount);
    }

    // 6. Walk events, writing one output Excel row per event.
    const reservedCtx = { ...this.reservedSheetCtx(), __activeSource__: activeSource };
    let outputRowIdx = 0;
    let dataRowIter = 0;

    const writeRow = (
      targetRowNum: number,
      tmpl: (typeof templateRows)[number],
      ctx: Record<string, unknown>,
    ) => {
      const targetRow = sheet.getRow(targetRowNum);
      if (tmpl.height) targetRow.height = tmpl.height;
      // ADR-0040 § "Outline level" — same replication on the grouped path.
      targetRow.outlineLevel = tmpl.outlineLevel ?? 0;
      for (const [colNumber, { template, rawValue, style }] of tmpl.cells) {
        const cell = targetRow.getCell(colNumber);
        if (style && Object.keys(style).length > 0) cell.style = { ...style };
        if (VAR_PATTERN.test(template)) {
          const normalized = normalizeTemplate(template, this.columns);
          cell.value = renderCellValue(
            normalized,
            evalCellAt(sheet.name, cell.address, normalized, ctx),
            style,
          );
        } else if (template) {
          cell.value = rawValue;
        }
      }
      targetRow.commit();
    };

    for (const ev of events) {
      if (ev.kind === 'data') {
        for (const tmplOffset of dataRowOffsets) {
          const ctx = {
            ...reservedCtx,
            ...ev.row,
            __rownum: dataRowIter + 1,
            Rows: dataRows,
          };
          writeRow(st.dataStartRow + outputRowIdx, templateRows[tmplOffset]!, ctx);
          outputRowIdx++;
        }
        dataRowIter++;
      } else {
        if (ev.level - 1 >= subtotalOffsets.length) continue;
        const tmplOffset = subtotalOffsets[ev.level - 1]!;
        // ADR-0038: subtotal aggregates scope to the current group's
        // rows — bind `Rows` and `Source[Col]` resolution to that
        // subset while keeping `__activeSource__` / reserved sheets.
        const ctx = {
          ...reservedCtx,
          Rows: ev.groupRows,
        };
        writeRow(st.dataStartRow + outputRowIdx, templateRows[tmplOffset]!, ctx);
        outputRowIdx++;
      }
    }

    // ADR-0066: restore outside-block cells to ORIGINAL row positions.
    if (outsideSnapshots.length > 0) {
      for (const snap of outsideSnapshots) {
        // Clear value AND style at the shifted position — see
        // renderDataRows step 5 (style-only ghost otherwise).
        const shifted = sheet.getRow(snap.row + insertDelta).getCell(snap.col);
        shifted.value = null;
        shifted.style = {};
        const orig = sheet.getRow(snap.row).getCell(snap.col);
        orig.value = snap.value;
        if (snap.style && Object.keys(snap.style).length > 0) {
          orig.style = { ...snap.style };
        }
      }
    }

    restoreOutsideMerges?.();

    // ADR-0040 (ROADMAP G5), grouped path. The delta here counts the
    // subtotal and repeated group rows too, which is correct: the rule is
    // stated over rows the block grew by, not over data records.
    // Several blocks: placed by `renderSheet`, as in `renderDataRows`.
    if (st.blocks.length <= 1) {
      extendRangesForExpansion(sheet, st.dataStartRow, st.dataEndRow, insertDelta);
    }
    return insertDelta;
  }

  private renderDataCols(
    sheet: ExcelJS.Worksheet,
    block: DataBlock,
    dataRows: Row[],
    staticCtx: Record<string, unknown>,
    rowShift: number,
  ) {
    const colSpan =
      block.directives.find((d) => d.kind === 'repeat')?.kind === 'repeat'
        ? (block.directives.find((d) => d.kind === 'repeat') as { colSpan: number }).colSpan
        : 1;
    const startRow = block.startRow + rowShift;
    const endRow = block.endRow + rowShift;
    const tColStart = block.templateColStart;
    const tColEnd = block.templateColEnd;

    if (tColStart === 0) return;
    if (dataRows.length === 0) {
      // ADR-0080: a right block over zero rows renders no record. Its
      // template cells stay in place but empty, so no `{{ }}` text leaks.
      for (let r = startRow; r <= endRow; r++) {
        for (let c = tColStart; c <= tColEnd; c++) sheet.getRow(r).getCell(c).value = null;
      }
      return;
    }

    // Read template cells: for each row in block, read the template column range
    type TemplateCell = {
      template: string;
      rawValue: ExcelJS.CellValue;
      style: Partial<ExcelJS.Style>;
    };
    const templateData: Map<number, Map<number, TemplateCell>> = new Map();
    const colWidths: Map<number, number | undefined> = new Map();

    for (let r = startRow; r <= endRow; r++) {
      const row = sheet.getRow(r);
      const rowCells = new Map<number, TemplateCell>();
      for (let c = tColStart; c <= tColEnd; c++) {
        const cell = row.getCell(c);
        const val = cellString(cell.value);
        rowCells.set(c, {
          template: val,
          // #122: keep the original CellValue for cells without a marker,
          // as the down-repeat path does. Issue #46: a shared formula is
          // made standalone before it is cloned across records.
          rawValue: unshareFormula(cell.value, sheet),
          style: cell.style ? { ...cell.style } : {},
        });
      }
      templateData.set(r, rowCells);
    }

    // Save template column widths
    for (let c = tColStart; c <= tColEnd; c++) {
      colWidths.set(c, sheet.getColumn(c).width);
    }

    // Render: first data record goes into the template column, rest go to the right
    for (let i = 0; i < dataRows.length; i++) {
      const rowData = dataRows[i];
      const colOffset = i * colSpan;

      for (let r = startRow; r <= endRow; r++) {
        const rowCells = templateData.get(r);
        if (!rowCells) continue;

        for (let c = tColStart; c <= tColEnd; c++) {
          const targetCol = c + colOffset;
          const cell = sheet.getRow(r).getCell(targetCol);
          const tmpl = rowCells.get(c);
          if (!tmpl) continue;

          if (VAR_PATTERN.test(tmpl.template)) {
            const normalized = normalizeTemplate(tmpl.template, this.columns);
            // Use row data for [field], static context for aggregates.
            // #134: `__rownum` is the 1-based record index ROW() reads,
            // the same value the down-repeat path provides.
            const ctx = { ...staticCtx, ...rowData, __rownum: i + 1 };
            cell.value = renderCellValue(
              normalized,
              evalCellAt(sheet.name, cell.address, normalized, ctx),
              tmpl.style,
            );
          } else if (tmpl.template) {
            // ADR-0046 (#122): re-emit the ORIGINAL CellValue, so a number,
            // Boolean, date, formula, or rich-text cell keeps its type in
            // every record instead of becoming `String(value)`.
            cell.value = tmpl.rawValue;
          }

          if (Object.keys(tmpl.style).length > 0) {
            cell.style = { ...tmpl.style };
          }
        }

        // Copy column widths
        for (let c = tColStart; c <= tColEnd; c++) {
          const w = colWidths.get(c);
          if (w) {
            sheet.getColumn(c + colOffset).width = w;
          }
        }
      }
    }
  }

  // ADR-0011: reserved-sheet contents live under namespaced keys in
  // ctx so cell expressions can resolve `{{ __config__[key] }}` etc.
  // ADR-0012: __sources__ exposes named source row sets so cross-source
  // aggregates like `SUM(Customers[Amount])` can resolve at eval time.
  private reservedSheetCtx(): Record<string, unknown> {
    return {
      // ADR-0056: system keys are readable alongside author-defined rows.
      __config__: this.configValues,
      __inputs__: this.parsed.resolvedInputs ?? {},
      __lists__: this.parsed.listSheets,
      __sources__: this.sources,
    };
  }

  // ADR-0014: filter primary rows to only those with a matching joined
  // row (inner semantics). Each surviving primary row carries its
  // matched joined row in `__joinedRow__` for the renderer to expose
  // through ctx at row eval time.
  private applyJoin(rows: Row[], block: DataBlock | undefined): Row[] {
    const join = block?.join;
    if (!join) return rows;
    const joinedRows = this.sources[join.joinedSource]?.rows ?? [];
    // ADR-0014 (#129): pair each primary row with the FIRST joined row
    // whose key compares equal under ADR-0009 — `"01"` and `1` are the
    // same key. An empty key never matches.
    const index = buildEqualityIndex(joinedRows, join.joinedKey);
    const matched: Row[] = [];
    for (const primary of rows) {
      const v = primary[join.primaryKey];
      if (isEmpty(v)) continue;
      const joined = index.find(v);
      if (!joined) continue; // inner: drop unmatched
      matched.push({
        ...primary,
        __joinedRow__: { [join.joinedSource]: joined },
      });
    }
    return matched;
  }

  private buildStaticContext(
    fileKey: GroupKey,
    sg: SheetGroup,
    activeSource = 'default',
  ): Record<string, unknown> {
    const ctx: Record<string, unknown> = this.reservedSheetCtx();
    // Group keys (overlay)
    for (const [k, v] of Object.entries(fileKey.values)) ctx[k] = v;
    for (const [k, v] of Object.entries(sg.key.values)) ctx[k] = v;
    ctx['Rows'] = sg.rows;
    // ADR-0012: active source for the surrounding data block.
    ctx['__activeSource__'] = activeSource;
    return ctx;
  }

  private renderString(tmpl: string, data: Record<string, string>): string {
    const normalized = normalizeTemplate(tmpl, this.columns);
    const ctx: Record<string, unknown> = { ...this.reservedSheetCtx(), ...data };
    // ADR-0009: stringify with canonical form so Booleans, numbers, and
    // empty values render consistently across call sites.
    return canonicalString(evalCell(normalized, ctx));
  }

  private renderFilenameDetail(
    key: GroupKey,
    fileGroup: FileGroup,
  ): { filename: string; warnings: XtlWarning[] } {
    const pattern = this.parsed.meta.output_file_pattern;
    const rendered = this.renderRawFilename(pattern, key, fileGroup);
    // ADR-0002: Output filenames MUST be sanitized.
    return sanitizeFilename(rendered);
  }

  private renderRawFilename(pattern: string, key: GroupKey, fileGroup: FileGroup): string {
    if (!pattern) return 'output.xlsx';
    if (!VAR_PATTERN.test(pattern)) return pattern;

    // If no file group keys exist, use the first source row as filename context.
    const data: Record<string, string> = { ...key.values };
    if (Object.keys(data).length === 0) {
      const firstRow = fileGroup.sheetGroups[0]?.rows[0];
      if (firstRow) {
        for (const [k, v] of Object.entries(firstRow)) {
          // ADR-0009: filename-pattern context uses canonical string form.
          data[k] = canonicalString(v);
        }
      } else {
        // ADR-0080: with zero rows there is no first row; source columns
        // evaluate as empty instead of leaking their names.
        for (const column of this.columns) data[column] = '';
      }
    }

    return this.renderString(pattern, data);
  }
}

function mergeContexts(a: GroupKey, b: GroupKey): Record<string, string> {
  return { ...a.values, ...b.values };
}

function findSheetGroups(groups: SheetGroup[], st: SheetTemplate): SheetGroup[] {
  // #119: match by producing template, not by key subset — a template
  // with keys (Region, Customer) yields groups that also carry Region.
  return groups.filter((g) => g.template === st.originalName);
}

function renderCellValue(
  normalizedTemplate: string,
  value: unknown,
  style: Partial<ExcelJS.Style> | undefined,
): ExcelJS.CellValue {
  value = normalizeFiniteValue(value);
  // ADR-0025: an XtlErrorCell marker (e.g., from division by zero)
  // becomes a real ExcelJS error cell value regardless of cell
  // numFmt. Single-expression text-format and mixed-text cells
  // still stringify via canonicalString → "#DIV/0!" so authors
  // see the readable form when they explicitly request text.
  if (isErrorCellMarker(value)) {
    const numFmt = typeof style?.numFmt === 'string' ? style.numFmt : undefined;
    if (numFmt === '@' || !isSingleExpression(normalizedTemplate)) {
      return value.__xl3_error__ as ExcelJS.CellValue;
    }
    return { error: value.__xl3_error__ } as unknown as ExcelJS.CellValue;
  }
  // ADR-0039: HYPERLINK() marker → ExcelJS `{ text, hyperlink }` shape.
  // Only when the whole cell is a single HYPERLINK expression; mixed-text
  // cells fall through to canonicalString and the link is lost (authors
  // should use a single-expression cell for clickable links).
  if (isHyperlinkMarker(value) && isSingleExpression(normalizedTemplate)) {
    return { text: value.text, hyperlink: value.__xl3_hyperlink__ } as ExcelJS.CellValue;
  }
  const numFmt = typeof style?.numFmt === 'string' ? style.numFmt : undefined;
  const singleExpression = isSingleExpression(normalizedTemplate);

  // ADR-0009: mixed-text cells and `@` text-format single-expression
  // cells stringify via canonical form (Booleans uppercase, etc.).
  if (!singleExpression) return canonicalString(value) as ExcelJS.CellValue;
  if (numFmt === '@') return canonicalString(value) as ExcelJS.CellValue;
  if (numFmt && isDateNumFmt(numFmt)) return normalizeFiniteValue(coerceDateValue(value, numFmt));
  if (numFmt && isNumericNumFmt(numFmt))
    return normalizeFiniteValue(coerceNumberValue(value, numFmt));
  return normalizeFiniteValue(preserveValue(value));
}

function isSingleExpression(tmpl: string): boolean {
  return /^\{\{\s*((?:(?!\}\}).)+)\s*\}\}$/.test(tmpl);
}

function preserveValue(v: unknown): ExcelJS.CellValue {
  if (v === null || v === undefined) return '' as ExcelJS.CellValue;
  if (v instanceof Date) return v as ExcelJS.CellValue;
  if (typeof v === 'number') return v as ExcelJS.CellValue;
  if (typeof v === 'boolean') return v as ExcelJS.CellValue;
  return String(v) as ExcelJS.CellValue;
}

function coerceNumberValue(v: unknown, numFmt: string): ExcelJS.CellValue {
  if (v === null || v === undefined || v === '') return '' as ExcelJS.CellValue;
  if (typeof v === 'number') return v as ExcelJS.CellValue;
  if (v instanceof Date) return v as ExcelJS.CellValue;
  if (typeof v === 'boolean') return Number(v) as ExcelJS.CellValue;

  const raw = String(v).trim();
  const parsed = parseNumber(raw);
  if (parsed !== null) return parsed as ExcelJS.CellValue;
  throw xtlError(
    'xl3/cell/numfmt-coercion',
    `Value cannot be coerced to a number for cell format "${numFmt}": ${raw}`,
  );
}

function coerceDateValue(v: unknown, numFmt: string): ExcelJS.CellValue {
  if (v === null || v === undefined || v === '') return '' as ExcelJS.CellValue;
  if (v instanceof Date) return v as ExcelJS.CellValue;
  if (typeof v === 'number') return excelSerialToDate(v) as ExcelJS.CellValue;

  const raw = String(v).trim();
  const parsed = parseStrictDate(raw);
  if (parsed) return parsed as ExcelJS.CellValue;
  throw xtlError(
    'xl3/cell/numfmt-coercion',
    `Value cannot be coerced to a date for cell format "${numFmt}": ${raw}`,
  );
}

function parseNumber(s: string): number | null {
  const percent = s.endsWith('%');
  const cleaned = s.replace(/,/g, '').replace(/%$/, '').trim();
  if (!/^-?\d+(\.\d+)?$/.test(cleaned)) return null;
  const n = Number(cleaned);
  return percent ? n / 100 : n;
}

function parseStrictDate(s: string): Date | null {
  const compact = s.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (compact) return buildDate(compact[1]!, compact[2]!, compact[3]!);

  const dateTime = s.match(
    /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/,
  );
  if (!dateTime) return null;
  return buildDate(
    dateTime[1]!,
    dateTime[2]!,
    dateTime[3]!,
    dateTime[4] ?? '0',
    dateTime[5] ?? '0',
    dateTime[6] ?? '0',
  );
}

function buildDate(
  year: string,
  month: string,
  day: string,
  hour = '0',
  minute = '0',
  second = '0',
): Date | null {
  const y = Number(year);
  const m = Number(month);
  const d = Number(day);
  const h = Number(hour);
  const min = Number(minute);
  const sec = Number(second);
  // ADR-0017: build the Date in UTC so the canonical-string form
  // (which uses UTC accessors) reads back the same wall-clock value
  // regardless of host timezone.
  const out = new Date(Date.UTC(y, m - 1, d, h, min, sec));
  if (
    out.getUTCFullYear() !== y ||
    out.getUTCMonth() !== m - 1 ||
    out.getUTCDate() !== d ||
    out.getUTCHours() !== h ||
    out.getUTCMinutes() !== min ||
    out.getUTCSeconds() !== sec
  ) {
    return null;
  }
  return out;
}

function excelSerialToDate(serial: number): Date {
  const utcDays = Math.floor(serial - 25569);
  const utcValue = utcDays * 86400000;
  const dateInfo = new Date(utcValue);
  const fractionalDay = serial - Math.floor(serial) + 0.0000001;
  const totalSeconds = Math.floor(86400 * fractionalDay);
  const seconds = totalSeconds % 60;
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor(totalSeconds / 60) % 60;
  // ADR-0017: build in UTC so the day/time round-trips identically
  // regardless of host timezone.
  return new Date(
    Date.UTC(
      dateInfo.getUTCFullYear(),
      dateInfo.getUTCMonth(),
      dateInfo.getUTCDate(),
      hours,
      minutes,
      seconds,
    ),
  );
}

function isDateNumFmt(numFmt: string | undefined): boolean {
  if (!numFmt) return false;
  const cleaned = stripQuotedNumFmt(numFmt).toLowerCase();
  if (cleaned === 'general' || cleaned === '@') return false;
  return /(^|[^a-z])[ymdhsa]+([^a-z]|$)/.test(cleaned) || cleaned.includes('am/pm');
}

function isNumericNumFmt(numFmt: string | undefined): boolean {
  if (!numFmt) return false;
  const cleaned = stripQuotedNumFmt(numFmt).toLowerCase();
  if (cleaned === 'general' || cleaned === '@' || isDateNumFmt(numFmt)) return false;
  return /[0#?]/.test(cleaned);
}

function stripQuotedNumFmt(numFmt: string): string {
  return numFmt
    .replace(/"[^"]*"/g, '')
    .replace(/\\./g, '')
    .replace(/\[[^\]]+\]/g, '');
}
