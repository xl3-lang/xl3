# 16 · XTL function vs Excel formula

## Opt in to formula reference adjustment (unreleased)

Add a `__render__` sheet to the template and fill these cells. There is no
header row: column A contains keys and column B literal values.

| Cell | Value |
|---|---|
| A1 | `formula_mode` |
| B1 | `adjust` |

For a single vertical, ungrouped data block, `=B2*2` now becomes
`=B3*2`, `=B4*2`, etc. in repeated rows. A footer `=SUM(B2:B2)`
becomes `=SUM(B2:B4)` for three records. `$B$2` stays fixed during
copying, while references to cells below the block follow structural
insertion even if they use `$`. Whole-column references are unchanged.

This also handles multi-row records, directive-row deletion and shared
formulas. Styles remain in the workbook. Cached formula results are cleared
and Excel is requested to recalculate on open; readers that do not calculate
formulas will not receive precomputed results from xl3.

The first version rejects multiple/horizontal/grouped blocks on a sheet
containing formulas, explicit sheet references, defined names, structured
references, whole-row ranges, array/spill formulas, INDIRECT and OFFSET.
Partial multi-row record ranges and ranges crossing stationary side columns
are also rejected.
Errors identify the template sheet and cell where applicable. Empty blocks
follow ADR-0080: static sheets and unrelated formulas remain, while formulas
inside the deleted block emit no copies. Formulas and surviving references
below the block move upward. A reference to a deleted cell, including a
range endpoint, raises `xl3/formula/invalid-reference`; ranges whose endpoints
survive can shrink. Any template containing `__render__` uses JS, including
an empty sheet or `preserve`: automatic backend selection uses JS and
explicit WASM fails for conversion, preview and input discovery.

Leave the setting absent, or use `preserve`, for the existing behavior
described below. Test a copy of an existing template before enabling
adjustment. Full rules: [ADR-0081](../../spec/decisions/0081-opt-in-formula-adjustment.md).

An absent sheet or option defaults to `preserve`. An unknown non-empty key
raises `xl3/render/unknown-option`; a declared empty or invalid mode raises
`xl3/formula/invalid-mode`. `__render__` is removed from the output and is
not an expression dictionary: `__render__[...]` raises
`xl3/eval/unsupported-syntax` in cells and input metadata.

Existing `__config__.formula_mode` author values keep their meaning and do
not select a mode or change backend selection. Only templates testing the
earlier, unreleased PR #112 format need to move the rendering-option row
from `__config__` to `__render__`; existing author values stay where they are.

## Common gotchas — start here

The formula-preservation examples below describe the default `preserve` mode.

You probably arrived here because something didn't work the way
you expected. The most likely cases:

### "I want `₩1,234,567` in a cell, `TEXT([Amount], "₩#,##0")` doesn't work"

XTL's `TEXT()` ships a small format-token set; currency tokens
aren't in it. The right answer is the cell's **number format**:

| Step | Where |
|---|---|
| 1. In the template cell, set the cell format to `"₩"#,##0` | Excel's Format Cells dialog → Custom |
| 2. Put `{{ [Amount] }}` (the bare number) in that cell | XTL substitution |

The rendered cell holds the number, Excel displays it as
`₩1,234,567`. Sorting, filtering, and downstream formulas all
keep working because the value is still a number.

The same pattern handles `(1,234)` accounting-style negatives
(`#,##0;(#,##0)`), percentages (`0.00%`), and dates
(`yyyy-mm-dd`).

### "I want `=B2*2` to compute per-row, but every row shows the same answer"

xl3 preserves your formula text verbatim across `@repeat` row
expansion — it does **not** rewrite `B2` into `B3`, `B4`, etc.
(See ADR-0046 for the contract.)

Use an XTL expression instead:

```text
{{ [Amount] * 2 }}
```

This evaluates per row at render time and writes the computed
number into each cell. Same result, no row-reference confusion.

### "My per-row math must read a *template* cell (a header parameter), which XTL can't reference"

XTL expressions see **source columns**, not other template cells. When
a per-row computation depends on a parameter cell in the sheet itself
(a rate in `$Q$6`, per-column weights in row 6 — the "distribute
`[Qty]` across locations by the header row" pattern), XTL can't
express it — and a plain `=R7/$Q$6*H$6` breaks because references are
copied verbatim per row (previous gotcha).

The escape hatch is a native formula written to be **row-agnostic**:
reference the current row through `INDIRECT(…&ROW())` so the identical
formula text is correct on every expanded row:

```text
H (data row):  =IFERROR(INDIRECT("R"&ROW())/$Q$6*H$6, 0)
Q (row sum):   =IFERROR(SUM(INDIRECT("H"&ROW()&":P"&ROW())), 0)
```

Here `R` holds an XTL marker (`{{ [Qty] }}`) that renders a number;
`$Q$6` / `H$6` are ordinary absolute/mixed references to the header
parameters, which are outside the block and never shift.

Four caveats that make this production-safe:

- **Mind `INDIRECT`'s volatility.** Volatile functions recompute on
  every recalculation event, so sheets with very many of these cells
  get sluggish. At report scale (hundreds to a few thousand rows) the
  cost is negligible — but treat the pattern as an escape hatch, not
  the default; prefer XTL wherever the same result is expressible.
- **Keep the formula's precedents static.** Converted outputs carry no
  full-recalc flag, so a native formula must not depend on *another
  formula's cached value* — replace parameter-cell formulas (e.g.
  `=SUM(H6:P6)`) with literal values, or accept stale caches. Cells
  the engine writes and cache-less formula cells are safe precedents:
  both are fresh when Excel opens the file.
- **Wrap in `IFERROR(…, 0)`.** At *template* time the marker cell
  holds text, so a recalculating open-and-save would otherwise bake a
  `#VALUE!` cache into the shipped template. (See the round-trip
  hazards in
  [Authoring xl3 templates with an LLM](../llm-template-authoring.md#excel-round-trips-formula-caches-and-programmatic-editing).)
- **Verification changes.** These cells hold formulas, not values —
  assert them after a real recalculation (Excel, or headless
  LibreOffice), not by reading the file. Prefer XTL cells wherever the
  same result is expressible; use this pattern only when the
  computation genuinely lives in template cells.

### "I want a total at the bottom; `=SUM(B2:B5)` doesn't extend when rows multiply"

Same root cause — xl3 doesn't rewrite range references. Two
options:

- **Whole-column reference in a different column**: `=SUM(B:B)` in C,
  provided column B contains only values intended for that total. Putting
  this formula in column B includes itself and creates a circular reference.
- **XTL aggregate**: put `{{ SUM([Amount]) }}` in the footer cell.
  This computes at render time and writes the number.

### "I want a clickable link per row"

Use the XTL `HYPERLINK()` function (URL/label can both reference
columns):

```text
{{ HYPERLINK([Url], [Label]) }}
```

For static URLs, a plain `=HYPERLINK("https://...", "label")`
formula in the cell also works (xl3 preserves it).

### "I want `IF(...)` with five branches; the nesting is unreadable"

`IFS(c1, v1, c2, v2, ...)` is the XTL function for multi-branch
conditionals. End with `TRUE, default` as the fallback:

```text
{{ IFS([R] > 10000, "VIP", [R] > 1000, "Standard", TRUE, "Lite") }}
```

### "I want `SUM(Qty * Price)` like `SUMPRODUCT` or an array formula"

XTL aggregates don't accept per-row arithmetic inside the argument.
`{{ SUM([Qty] * [Price]) }}`, `{{ SUM([A] + [B]) }}`,
`{{ AVERAGE([Net] - [Cost]) }}` and similar shapes raise
`xl3/eval/bad-aggregate-arg` at parse time (ADR-0059). The argument
must be a single column reference: `[Column]` or `Source[Column]`.

Three options, in order of preference:

1. **Helper column upstream** — add an `Amount` column to the source
   (computed or pre-multiplied), then `{{ SUM([Amount]) }}`. This is
   the canonical XTL pattern for "sum of A × B" totals.
2. **Native Excel `SUMPRODUCT` in the footer cell** — xl3 preserves
   cell formulas verbatim (ADR-0046). Write
   `=SUMPRODUCT(E2:E10000, F2:F10000)` directly in the footer cell.
   Use overshoot ranges (`E2:E10000`) since the rendered row count is
   unknown at authoring time. Mind the two footer pitfalls (self-
   column reference; row-overshoot double-count) — see
   [LLM authoring guide § Footer pitfalls](../llm-template-authoring.md#footer-pitfall-1--self-column-sum-raises-순환-참조-circular-reference).
3. **Per-row XTL cell + helper column in the rendered output** —
   put `{{ [Qty] * [Price] }}` in a row-level cell (this works,
   it's a non-aggregate context) and footer it with
   `{{ SUM([HelperColumn]) }}` only if HelperColumn is also a source
   column. Otherwise you're back to option 1 or 2.

Why the restriction: XTL 0.x keeps the function surface small and
predictable. Per-row computed aggregation (Excel's array-formula
behavior) is a deferred feature — see ADR-0059 § "Why not allow
`SUM([a] + [b])`".

### "I'm looking for `SUMIF` / `COUNTIF` / `AVERAGEIF`"

Don't reach for the function — use the data-block pattern.
For "sum amounts where status = VIP":

```text
{{ @filter [Status] = "VIP" }}
{{ @repeat down }}
... data row template ...
{{ SUM([Amount]) }}
```

If you need both the filtered total AND the unfiltered rows
displayed, put `=SUMIF(B:B, "VIP", C:C)` directly in the cell —
xl3 keeps the formula and Excel evaluates at open.

### "I want `ISBLANK(x)`"

It exists as of 0.5.x (ADR-0047). Returns `true` when the value
is empty per ADR-0007 — including whitespace-only strings.

```text
{{ IF(ISBLANK([Memo]), "(none)", [Memo]) }}
```

You can also use `IFEMPTY([Memo], "(none)")` for the fallback
form. They check the same predicate.

---

## The general rule

> **Use XTL `{{ ... }}` only when the value must be known before
> the workbook is written. Otherwise, put the formula in the
> cell and let Excel evaluate at open.**

The boundary is render time:

- **Before render — XTL only:** `@filter`, `@sort`, `@top`,
  `@group`, `@subtotal`, source-data aggregates (`SUM`, `COUNT`,
  …), cross-source `XLOOKUP`, `output_file_pattern`,
  `__sheet_name_pattern__`, `__inputs__` defaulting. Excel
  cannot reach into these — there's no cell for it to evaluate
  in.
- **After render — Excel is fine:** cell display formatting,
  per-cell math on rendered values, string transformations on
  output values, type tests, date-component extraction from
  output cells.

The principle is normative — ADR-0043 — and it keeps the XTL
function surface small by construction. Every Excel function not
in XTL's table is intentionally an Excel-formula path.

---

## Side-by-side cheat sheet

| Goal | XTL way | Excel-formula way | Pick |
|---|---|---|---|
| Show `1,234,567.00` for a number | `{{ TEXT([A], "#,##0.00") }}` (string) | Cell `numFmt = "#,##0.00"`, value `{{ [A] }}` (number) | **Excel-formula** for visual; XTL when you need the string |
| Show `₩1,234,567` | (not supported in XTL) | Cell `numFmt = "₩"#,##0` | **Excel-formula** |
| Show negative in parens | (not supported) | Cell `numFmt = #,##0;(#,##0)` | **Excel-formula** |
| Per-row math (`*2`) | `{{ [A] * 2 }}` | `=B2*2` ❌ doesn't rewrite per row | **XTL** |
| Footer SUM over expanding range | `{{ SUM([A]) }}` | `=SUM(B:B)` whole-column works | Either |
| Sum of A × B (SUMPRODUCT) | helper column upstream + `{{ SUM([Amount]) }}` | `=SUMPRODUCT(E2:E10000, F2:F10000)` in footer cell | **Excel-formula** or helper column — `SUM([A]*[B])` raises `xl3/eval/bad-aggregate-arg` |
| Static hyperlink | (no need) | `=HYPERLINK("...", "label")` | **Excel-formula** |
| Per-row dynamic hyperlink | `{{ HYPERLINK([Url], [Label]) }}` | not feasible (quoting hell) | **XTL** |
| Filter rows for "this month" | `{{ @filter MONTH([Date]) = MONTH(TODAY()) }}` | (Excel can't filter pre-render) | **XTL only** |
| Filename "previous month" | `{{ TEXT(EDATE(TODAY(), -1), "YYYY-MM") }}.xlsx` | (no formula path in filename) | **XTL only** |
| Multi-branch tier label | `{{ IFS([R]>10000, "VIP", [R]>1000, "Std", TRUE, "Lite") }}` | `=IFS(B2>10000, "VIP", ...)` | Either; XTL when filter/group depends on it |
| Conditional aggregate | `@filter` + `SUM` block | `=SUMIF(B:B, "VIP", C:C)` | XTL for block totals; Excel-formula for cross-cutting |
| `MOD` / `INT` / `SQRT` / `POWER` | (not supported in XTL) | Cell formula | **Excel-formula** |
| Blank check | `ISBLANK([X])` or `IFEMPTY([X], "fallback")` | `=ISBLANK(B2)` | Either; ISBLANK matches the Excel idiom |
| Other `IS*` type tests | (not supported) | `=ISNUMBER(B2)` etc. | **Excel-formula** |

---

## Quick decision tree

```
Does the value affect:
  • which rows render?           → @filter / @sort       (XTL)
  • how rows are grouped?        → @group / @subtotal    (XTL)
  • the output filename?         → {{ ... }}             (XTL)
  • the sheet name?              → {{ ... }}             (XTL)
  • a __inputs__ default?        → {{ ... }}             (XTL)
  • per-row computed display?    → {{ ... }}             (XTL)
  • how a cell *looks*?          → cell numFmt           (Excel-side)
  • a per-row formula?           → {{ ... }} expression  (XTL)
  • a whole-column / static calc?→ =FORMULA in cell      (Excel-side)
```

---

## Why this rule exists

The XTL function surface stays small by construction (ADR-0043)
so porters have a clear catalog to implement. Adding functions
for cell-output use only duplicates what Excel already does and
bloats the spec.

The trade-off: an xl3 output workbook isn't fully self-contained
when authors use cell formulas — opening it depends on Excel
recalculating. For most operational reports this is the expected
workflow.

When you find yourself reaching for a function XTL doesn't have:

1. **Is the value used inside a directive (`@filter`, `@sort`,
   `@top`, `@group`, `@subtotal`) or in a `output_file_pattern` /
   `__sheet_name_pattern__`?** → It must be XTL. If XTL doesn't
   provide what you need, file an issue using the "Function
   re-proposal" template (see GitHub issues).
2. **Otherwise** → put the Excel formula directly in the cell.
   xl3 preserves it; Excel evaluates at open time.

## See also

- [ADR-0043 — Excel-native preference principle](../../spec/decisions/0043-excel-native-preference.md)
- [ADR-0044 — Function batch accepted](../../spec/decisions/0044-function-batch-accepted.md)
- [ADR-0045 — Function batch rejected](../../spec/decisions/0045-function-batch-rejected.md)
- [ADR-0046 — Cell formula preservation contract](../../spec/decisions/0046-cell-formula-preservation.md)
- [ADR-0047 — ISBLANK as IFEMPTY alias](../../spec/decisions/0047-isblank-as-ifempty-alias.md)
- [Cookbook 10 — Styling and branding](./10-styling-and-branding.md) — when `numFmt` is the right answer
- [Cookbook 11 — TEXT() formatting](./11-text-formatting.md) — when `TEXT()` *is* the right answer
- [Cookbook 12 — Empty values in depth](./12-empty-values.md) — IFEMPTY / ISBLANK companion
