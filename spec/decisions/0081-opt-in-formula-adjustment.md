# ADR 0081 - Opt-in formula reference adjustment

- **Status:** accepted
- **Date:** 2026-09-13
- **Spec target:** XTL 0.1, explicit formula adjustment mode
- **Affects:** ADR-0011, ADR-0046, ADR-0080, evaluation.md, parser, renderer, CLI through the existing APIs

## Context

ADR-0046 copies formula text verbatim. For a template row holding `B2*2`,
three output records all reference B2. A footer `SUM(B2:B2)` keeps that
range even though the footer moves to B5. This is compatible with the
old contract but does not implement ordinary per-record spreadsheet math.

Reference adjustment is a rendering responsibility, separate from executing
Excel functions. Under ADR-0043 and ADR-0048, the engine must not grow a
second Excel calculation engine to solve this problem.

## Decision

Add the optional reserved sheet `__render__` for template-controlled render
options. Column A contains the option key and column B its literal value.
There is no header row. For example:

```text
__render__!A1: formula_mode
__render__!B1: adjust
```

The only supported option in this revision is `formula_mode`:

- Omitted or `preserve`: ADR-0046 remains unchanged, including caches and
  verbatim references. Existing fixture 129 remains unchanged.
- `adjust`: explicitly opt in to the rules below. No host-side layout
  option is needed; CLI, JSON, and XLSX inputs use the same template setting.
- Any other value, including an explicitly empty value, raises
  `xl3/formula/invalid-mode`.

Keys and values are case-sensitive. Rows without a key are ignored. A
non-empty key other than `formula_mode` raises `xl3/render/unknown-option`;
this includes an accidentally authored `key` / `value` header row. An absent
sheet, empty sheet, or absent `formula_mode` option means `preserve`.

`__render__` is a declaration sheet, not an expression dictionary. Reading
`__render__[...]` in a cell or input metadata raises
`xl3/eval/unsupported-syntax`. The sheet is removed from output workbooks.

`__config__.formula_mode` remains an ordinary author-defined value. It does
not select a rendering mode, even when its value is `adjust` or `preserve`.
`{{ __config__[formula_mode] }}` reads that author value; an undeclared key
still raises `xl3/expression/unknown-name`. The existing config/input name
collision rule remains unchanged.

The parsed setting is available as optional `TemplateMeta.formula_mode`.
When that property is supplied, `writeConfigSheet` writes the option to a
hidden `__render__` sheet, separately from its normal `__config__` metadata.
When the property is omitted, it leaves any existing `__render__` sheet
untouched. No new public runtime export is needed.

### Supported layout and syntax

The first implementation supports at most one vertical, ungrouped data
block per formula-bearing sheet, including explicitly declared multi-row
blocks and stationary side areas. Grouped output files and sheet-name
expansion remain allowed; `@group` / `@subtotal` within a sheet, horizontal
blocks and multiple blocks on a formula-bearing sheet are rejected with
`xl3/formula/unsupported-layout`.

Only ordinary formulas containing unqualified A1 references are translated:
relative, absolute and mixed cells, rectangular ranges, and whole-column
ranges. String literals (including Excel's doubled quotes), numbers,
booleans, operators and function names are preserved. Formula functions
are not evaluated. Defined names, explicit sheet references (even to the
same sheet), external/structured references, whole-row ranges, array
formulas, spill syntax, INDIRECT and OFFSET are outside this first mode.
They raise `xl3/formula/unsupported-reference` with the template sheet/cell.
Authors can keep `preserve` for templates outside this scope.

### Coordinate rules

All translation starts from the original template coordinates, before
directive rows are removed. Each formula's original location is retained.

1. Remove directive rows from referenced row coordinates. A reference
   whose endpoint is a removed directive row raises
   `xl3/formula/invalid-reference`.
2. In block columns, references below the original block shift by
   `(recordCount - 1) * templateBlockHeight`. References in side columns
   do not receive this structural shift. Structural changes apply even
   to `$`-anchored rows, just as insertion differs from copying.
3. For a formula replicated with a record, add
   `recordIndex * templateBlockHeight` to relative row references.
   `$`-anchored rows do not receive this copy offset. Column references
   and their `$` anchors remain unchanged in a vertical repeat.
4. For a static formula with one or more emitted records, a rectangular
   range encompassing the complete template block row span in block columns
   grows with the block. If its
   last row equals the original block end, that endpoint grows to the
   last emitted row. An endpoint below the block shifts by rule 2.
   A scalar reference into the block continues to target the first copy.
5. A static range selecting only part of a multi-row record is ambiguous
   (the copies may be discontiguous) and is rejected. A range crossing
   moving block columns and stationary side columns at or below the
   block is also rejected. Whole-column ranges are left unchanged.
6. Formulas in side cells stay at their original positions after directive
   deletion; formulas in block-column footers move below the output block.
7. Direct self-references, including a footer `SUM(B:B)` placed in column B,
   and translated references outside Excel's row limit raise
   `xl3/formula/invalid-reference`. This is not a full cycle detector or
   an Excel formula syntax validator.

Whitespace can be a reference intersection operator: in
`SUM(B2 (B2:B2))`, both occurrences of B2 are references and must be
translated. A reference followed by parentheses must not be mistaken for
a function name (LOG10 is a built-in exception with A1-shaped spelling).
Direct reference arguments to ROW, COLUMN, ROWS and COLUMNS inspect
location/shape rather than cell values. Their references still translate,
but are excluded from the direct self-dependency check, including nested
parentheses around the reference. Expressions that calculate values inside
those arguments do not receive this exemption.

File and sheet existence follows ADR-0080. Zero records alone are not an
error: statically named sheets remain, and formula cells within the deleted
block emit no copies. Retained static formulas such as `TODAY()` remain
valid. Formulas below the block and references to surviving cells below it
move upward by the deleted block's height, within the block columns.

A direct reference to a deleted block cell, or a rectangular range whose
endpoint is a deleted block cell, raises `xl3/formula/invalid-reference`.
This is an invalid formula reference, not an empty-data error. A range
spanning the deleted rows can shrink when both endpoints survive. References
in stationary side columns and whole-column ranges follow the existing
coordinate rules. The engine does not invent an empty-table total or a
placeholder row.

### Shared formulas, caches and recalculation

Resolve shared-formula slaves to their effective formula at the original
cell, then emit standalone formulas. Never duplicate shared owners.
Clear cached results on all retained native formula cells in this mode,
including static dependent formulas. Write `fullCalcOnLoad="1"` so Excel
can recalculate when opened. This is a request to the consuming application;
xl3 does not calculate values or guarantee caches to readers that do not
recalculate. Styling, values and existing layout rules are unchanged.

### Engine selection and diagnostics

The JavaScript implementation supports `__render__`. Its presence requires
JS even when it is empty or declares `preserve`: conversion, preview and
input discovery in `auto` mode must use JS instead of letting an older WASM
engine ignore the sheet. Explicit `engine: 'wasm'` must fail clearly.
An author-defined `__config__.formula_mode` alone does not change backend
selection.
Other engines must implement the mode before claiming its fixtures; passing
the older corpus does not establish support for this addition.

Template analysis, preview and source validation reject unsupported formula
syntax/layout. Rendering additionally checks reference bounds and range
geometry against the actual emitted record count. Preview remains a file /
sheet plan, not proof of fully calculated or geometrically valid formulas.

## Verification

- Fixture 182: hand-authored formulas C2=`B2*2`, C3=`B3*2`, C4=`B4*2`,
  B5=`SUM(B2:B4)` after three records. Stage 2 checks formula XML and styles.
  Columns D and E also verify intersection-reference translation and a
  ROW formula referring to its own location without reading its value.
- Fixture 183: explicit cross-sheet formula is rejected with its cell location.
- Unit tests cover `$` anchors, directive deletion, shared formulas,
  multi-row records, stationary side areas, caches, one/zero records,
  unsupported syntax and unsafe references.

## Compatibility

Existing valid templates keep their behavior. ADR-0011 already reserves
the entire `^__[a-z]+__$` namespace for the engine, so introducing a declared
`__render__` sheet does not take an author-defined sheet name or config key.
The optional metadata field and five error codes are additive: four
`xl3/formula/*` codes and `xl3/render/unknown-option`. The existing 19 public
runtime exports are unchanged.

An earlier, unreleased revision of PR #112 placed the option in `__config__`.
Templates authored specifically for that revision must move the rendering
option row to `__render__`; author-defined config values stay in `__config__`.
This is a change to an unreleased PR format, not a migration of the released
template contract. The package is not released by this change.
