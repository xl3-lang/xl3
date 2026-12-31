import { xtlError } from './error-codes.js';

const TEMPLATE_BLOCK_RE = /\{\{(.*?)\}\}/g;
// ADR-0011: bracket field detection must not match the structured-ref
// form `__sheet__[key]` or `Source[Column]`. The bracket is a
// source-column reference only when not preceded by a word char.
const BRACKET_FIELD_RE = /(?<!\w)\[([^\]\r\n]+)\]/g;
const HAS_BRACKET_FIELD_RE = /(?<!\w)\[([^\]\r\n]+)\]/;
const BRACKET_OPERAND_RE = /^\[([^\]\r\n]+)\]$/;
// ADR-0012: structured-ref form `Source[Column]`. Captures source
// name and column. Source names start with a letter (so reserved
// `__sheet__[key]` is excluded).
const SOURCE_BRACKET_RE = /^([A-Za-z][A-Za-z0-9_]*)\[([^\]\r\n]+)\]$/;

const GO_KEYWORDS = ['else', 'end', 'define ', 'template ', 'block '];
const EXCEL_AGGREGATE_NAMES = new Set(['SUM', 'AVERAGE', 'AVG', 'MIN', 'MAX']);

// Function names whose top-level call shape always operates over a
// source's full row set, never over the current iterating row. Cells
// whose expression is exactly such a call are static (they do not
// start a data block) even when their args contain `Source[Column]`
// references.
const STATIC_CONTEXT_CALLS = new Set(['SUM', 'AVERAGE', 'AVG', 'MIN', 'MAX', 'COUNT', 'XLOOKUP']);

// #128: an aggregate call wherever it sits in an expression. Per ADR-0059
// its argument is exactly one column reference, so the call has a fixed
// shape. The reference feeds the aggregate's row set — it is not a
// current-row reference.
const AGGREGATE_CALL_RE =
  /(?<!\w)(?:SUM|AVERAGE|AVG|MIN|MAX|COUNT)\(\s*(?:[A-Za-z][A-Za-z0-9_]*)?\[[^\]\r\n]+\]\s*\)/gi;

export function isDataExpression(expr: string): boolean {
  // ADR-0038: a `@subtotal <agg>` cell is row-set scoped at render
  // time, not per-row. Reject it from the "data expression" classifier
  // so its host row does not become a regular per-row data row.
  if (/^@subtotal\b/i.test(expr.trim())) return false;
  // #66: bracket text inside a string literal is NOT a column reference —
  // `"Subtotal [Customer]"` renders as the literal text (the `[Customer]`
  // is never substituted), so it does not depend on the current row. Mask
  // `"..."` spans before bracket detection so such a literal is not
  // misclassified as a data expression (which, on a @subtotal row, would
  // otherwise demote the row / raise a spurious xl3/subtotal/mixed-row).
  // ADR-0028: literals have no escapes, so `"[^"]*"` matches each pair.
  // #128: column references that are aggregate arguments are masked too —
  // `ROUND(SUM([Amount]), 2)` reads the whole row set, so it is as static
  // as a top-level `SUM([Amount])`.
  const bare = expr.replace(/"[^"]*"/g, '').replace(AGGREGATE_CALL_RE, '');
  // A "data expression" is one whose value depends on the current
  // iterating row of a data block. Two shapes qualify:
  //
  // 1. A bare `[Field]` reference — always iterates the active source.
  //    The leading non-word boundary excludes `__sheet__[key]` and
  //    `Source[key]` matches.
  if (HAS_BRACKET_FIELD_RE.test(bare)) return true;
  //
  // 2. A `Source[Field]` reference NOT wrapped in a static-context
  //    call (aggregate or XLOOKUP). Inside an `@source Source` block,
  //    `{{ Source[Column] }}` resolves to the current row — that's a
  //    data expression. Inside a header / footer cell that just calls
  //    `SUM(Source[Column])` or `XLOOKUP("k", Source[a], Source[b])`,
  //    the brackets feed a full-row-set call and the cell is static.
  if (!/(?<!\w)[A-Za-z]\w*\[[^\]\r\n]+\]/.test(bare)) return false;
  const call = parseFunctionCall(expr.trim());
  if (call && STATIC_CONTEXT_CALLS.has(call.name.toUpperCase())) return false;
  return true;
}

export function isAggregateExpression(expr: string): boolean {
  const e = expr.trim();
  const fn = parseFunctionCall(e);
  if (
    fn &&
    (EXCEL_AGGREGATE_NAMES.has(fn.name.toUpperCase()) || fn.name.toUpperCase() === 'COUNT')
  ) {
    return true;
  }
  return false;
}

function isGoKeyword(s: string): boolean {
  const t = s.trim();
  return GO_KEYWORDS.some((kw) => t === kw.trim() || t.startsWith(kw));
}

/** Normalize a full template string (may contain multiple {{ }} blocks). */
export function normalizeTemplate(tmpl: string, columns: Set<string>): string {
  return tmpl.replace(TEMPLATE_BLOCK_RE, (_, inner: string) => {
    const trimmed = inner.trim();
    // ADR-0021: an empty template block (`{{ }}` or whitespace-only
    // between the delimiters) is a parse error. Without this guard
    // downstream eval would crash on splitFunctionArgs("") + getFunction(undefined).
    if (trimmed === '') {
      throw xtlError(
        'xl3/parser/empty-block',
        'Empty template block: {{ ... }} must contain an expression',
      );
    }
    // ADR-0051: an expression body whose `"` count is odd usually
    // means the author embedded `}}` inside a string literal — the
    // outer scanner closed at the inner `}}` and orphaned the
    // trailing `"`. Raise loudly instead of silently miscompiling.
    if ((trimmed.match(/"/g) ?? []).length % 2 === 1) {
      throw xtlError(
        'xl3/parser/unbalanced-literal',
        `Template block contains an unbalanced string literal; \`}}\` inside \`"..."\` does not close the block. Got: {{ ${trimmed} }}`,
      );
    }
    // An unpaired parenthesis outside a string literal or a column name
    // has no reading in the grammar. Raise instead of letting the block
    // fall through and render as its own source text.
    if (!scanStructure(trimmed).balanced) {
      throw xtlError(
        'xl3/eval/unsupported-syntax',
        `Unbalanced parentheses in expression: {{ ${trimmed} }}`,
      );
    }
    // ADR-0057: __lists__[name] is a list array and only valid as
    // the RHS of `@filter ... in` / `@filter ... !in`. Any other
    // shape (cell expression, function arg, non-filter directive)
    // is rejected.
    if (
      /__lists__\[/.test(trimmed) &&
      !/^@filter\b[\s\S]*\b!?in\b[\s\S]*__lists__\[/i.test(trimmed)
    ) {
      throw xtlError(
        'xl3/lists/invalid-use',
        `__lists__[...] is a list array and may only be used as the RHS of \`@filter ... in\` or \`@filter ... !in\`. Got: {{ ${trimmed} }}`,
      );
    }
    if (isGoKeyword(trimmed)) return `{{ ${trimmed} }}`;

    return `{{ ${normalizeInner(trimmed, columns)} }}`;
  });
}

function normalizeInner(expr: string, columns: Set<string>): string {
  // Issue #52: redundant parentheses wrapping the WHOLE expression
  // (`{{ ([a] + [b]) }}`, `{{ (SUM([x])) }}`) — strip one outer pair and
  // re-dispatch so the interior is normalized instead of leaking through
  // as a raw string. `(a + b) * c` is NOT single-wrapped (the first `)`
  // closes mid-expression), so the arithmetic path still handles it.
  if (isSingleWrapped(expr)) return normalizeInner(expr.slice(1, -1).trim(), columns);
  // ADR-0038: `@subtotal <aggregate>` is the same aggregate normalization
  // applied to its inner body. The renderer sets `ctx.Rows` to the
  // current group's row set before evaluating, so the same `sumRows
  // .Rows "Col"` form yields the group-scoped result.
  if (/^@subtotal\s+/i.test(expr)) {
    const inner = expr.replace(/^@subtotal\s+/i, '').trim();
    if (isAggregateExpression(inner)) return normalizeAggregate(inner);
    // The directive-parser layer validates aggregate shape and throws
    // xl3/subtotal/bad-aggregate; reaching here means a shape we
    // can't normalize.
    return inner;
  }
  // Aggregates
  if (isAggregateExpression(expr)) return normalizeAggregate(expr);

  const call = parseFunctionCall(expr);
  if (call) return normalizeFunctionCall(call.name, call.args, columns);

  // String concatenation with &
  if (hasTopLevelConcat(expr)) return normalizeConcatenation(expr, columns);

  // Arithmetic. normalizeArith returns a fully-parenthesized node; the
  // cell body is the whole expression, so strip the redundant outer pair.
  const arith = normalizeArith(expr, columns);
  if (arith) return arith.slice(1, -1);

  // ADR-0012: top-level Source[Column] cell expression.
  const sourced = expr.match(SOURCE_BRACKET_RE);
  if (sourced) return `sourceCell "${sourced[1]}" "${sourced[2].trim()}"`;

  const bracket = expr.match(BRACKET_OPERAND_RE);
  if (bracket) return `index . "${bracket[1].trim()}"`;

  return expr;
}

function normalizeAggregate(expr: string): string {
  const e = expr.trim();
  const call = parseFunctionCall(e);
  if (call) {
    // ADR-0024: arity check before specific dispatch.
    checkArity(call.name, call.args);
    const name = call.name.toUpperCase();
    if (name === 'COUNT' && call.args.length === 0) return 'len .Rows';
    if (name === 'COUNT' && call.args.length === 1) {
      const ref = parseFieldRef(call.args[0]);
      // ADR-0059 (#137): COUNT's argument is a column reference like every
      // other aggregate's. `COUNT("Amount")` used to count the column of
      // that name, and `COUNT(1)` failed later as an unknown column.
      if (!ref) throw badAggregateArg(name, call.args[0]);
      const rowsExpr = ref.source ? `(sourceRows "${ref.source}")` : '.Rows';
      return `countRows ${rowsExpr} "${ref.field}"`;
    }
    const rowsFn: Record<string, string> = {
      SUM: 'sumRows',
      AVERAGE: 'avgRows',
      AVG: 'avgRows',
      MIN: 'minRows',
      MAX: 'maxRows',
    };
    if (rowsFn[name] && call.args.length === 1) {
      const ref = parseFieldRef(call.args[0]);
      // ADR-0059: SUM/AVERAGE/MIN/MAX (and 1-arg COUNT) arguments
      // MUST be column references — `[Column]` or `Source[Column]`.
      // Literals, expressions, and function calls are rejected.
      if (!ref) throw badAggregateArg(name, call.args[0]);
      const rowsExpr = ref.source ? `(sourceRows "${ref.source}")` : '.Rows';
      return `${rowsFn[name]} ${rowsExpr} "${ref.field}"`;
    }
  }
  return e;
}

// ADR-0059: the leading sentence is the stable diagnostic substring that
// fixtures match on; the remediation block after it is informational and
// may evolve.
function badAggregateArg(name: string, arg: string): Error {
  return xtlError(
    'xl3/eval/bad-aggregate-arg',
    `${name} requires a column reference as its argument (\`[Column]\` or \`Source[Column]\`); got \`${arg}\`. ` +
      `Aggregates over per-row arithmetic / expressions are out of scope in XTL 0.x (ADR-0059). ` +
      `Fix options: (1) add a helper column in the source (e.g., \`Amount = Qty * Price\`) and use \`${name}([Amount])\`; ` +
      `(2) put a native Excel formula in the cell — xl3 preserves it verbatim per ADR-0046 (e.g., \`=SUMPRODUCT(E2:E10000, F2:F10000)\`); ` +
      `(3) compute the per-row value in a non-aggregate cell first. ` +
      `See docs/guides/03-aggregates.md "What doesn't work".`,
  );
}

// ADR-0012: extract (source?, field) from `[Field]` or `Source[Field]`.
function parseFieldRef(arg: string): { source?: string; field: string } | null {
  const a = arg.trim();
  const sourced = a.match(SOURCE_BRACKET_RE);
  if (sourced) return { source: sourced[1], field: sourced[2].trim() };
  const bare = a.match(BRACKET_OPERAND_RE);
  if (bare) return { field: bare[1].trim() };
  return null;
}

// ADR-0013: XLOOKUP(value, Source[lookupCol], Source[returnCol], [fallback])
// is rewritten so the runtime function can do the search.
function normalizeXlookup(args: string[], columns: Set<string>): string {
  const refLookup = parseFieldRef(args[1]);
  const refReturn = parseFieldRef(args[2]);
  if (!refLookup?.source) {
    throw xtlError(
      'xl3/xlookup/bare-bracket',
      `XLOOKUP arg 2 must be a source-prefixed bracket reference like Customers[Account]`,
    );
  }
  if (!refReturn?.source) {
    throw xtlError(
      'xl3/xlookup/bare-bracket',
      `XLOOKUP arg 3 must be a source-prefixed bracket reference like Customers[Name]`,
    );
  }
  if (refLookup.source !== refReturn.source) {
    throw xtlError(
      'xl3/xlookup/source-mismatch',
      `XLOOKUP arg 2 source "${refLookup.source}" and arg 3 source "${refReturn.source}" must match`,
    );
  }
  const lookupValue = normalizeValueArg(args[0], columns);
  const rowsExpr = `(sourceRows "${refLookup.source}")`;
  const head = `xlookupRows ${rowsExpr} ${lookupValue} "${refLookup.field}" "${refReturn.field}"`;
  if (args.length === 4) {
    return `${head} ${normalizeValueArg(args[3], columns)}`;
  }
  return head;
}

function normalizeConcatenation(expr: string, columns: Set<string>): string {
  // #131: split only at a top-level `&`. One inside a string literal
  // (`" & "`), a reference (`[R&D]`), or a nested call is text.
  const parts = splitTopLevelConcat(expr)
    .map((p) => p.trim())
    .filter(Boolean);
  const args = parts.map((p) => {
    // One string literal — not `"a" - "b"`, which also starts and ends
    // with a quote but is arithmetic.
    if (/^"[^"]*"$/.test(p) || (p.startsWith("'") && p.endsWith("'"))) return p;
    if (columns.has(p)) return `(index . "${p}")`;
    // #131: an operand that is an expression is evaluated, not written out
    // as its own source text.
    if (isConcatExpressionOperand(p, columns)) return normalizeValueArg(p, columns);
    return `"${p}"`;
  });
  return 'concat ' + args.join(' ');
}

// The `&` operands that are expressions: a reference, a parenthesized
// group, a call to a known function, or an arithmetic chain. Anything else
// — a bare number or bare text — keeps its long-standing reading as
// literal text.
function isConcatExpressionOperand(p: string, columns: Set<string>): boolean {
  if (BRACKET_OPERAND_RE.test(p) || SOURCE_BRACKET_RE.test(p) || RESERVED_REF_RE.test(p)) {
    return true;
  }
  // `(draft)` is bare text in parentheses, not a group to evaluate.
  if (isSingleWrapped(p)) return isEvaluable(p.slice(1, -1).trim(), columns);
  const call = parseFunctionCall(p);
  if (call) return call.name.toUpperCase() in FUNCTION_ARITY;
  // Read the shape only. Normalizing here and again when the operand is
  // used repeated the work of every nesting level below this one.
  return parseArithChain(p) !== null;
}

// True when `p` is made only of things the grammar evaluates: a literal, a
// reference, a call to a known function, an arithmetic chain, a group of
// those, or a `&` join of those. Bare text is not — XTL has long rendered
// an unquoted word as itself, and that reading is kept wherever text and
// expressions can be told apart.
function isEvaluable(p: string, columns: Set<string>): boolean {
  if (/^"[^"]*"$/.test(p) || NUMERIC_OPERAND_RE.test(p)) return true;
  if (isConcatExpressionOperand(p, columns)) return true;
  if (!hasTopLevelConcat(p)) return false;
  return splitTopLevelConcat(p)
    .map((part) => part.trim())
    .filter(Boolean)
    .every((part) => isEvaluable(part, columns));
}

const OP_FUNCS: Record<string, string> = {
  '*': 'mul',
  '/': 'div',
  '+': 'add',
  '-': 'sub',
};

const ARITH_OPS = new Set(['*', '/', '+', '-']);
const NUMERIC_OPERAND_RE = /^-?(\d+(\.\d+)?|\.\d+)([eE][+-]?\d+)?$/;
// ADR-0011: reserved structured-ref like `__config__[key]` (mirrors
// RESERVED_REF_RE in template-eval). Valid as an arithmetic operand.
const RESERVED_REF_RE = /^__([a-z]+)__\[([^\]\r\n]+)\]$/;

// A number up to its exponent marker: the `-` or `+` that follows belongs
// to the number (`1e-5`), not to the chain.
const EXPONENT_HEAD_RE = /^-?(\d+(\.\d+)?|\.\d+)[eE]$/;

// Split an expression into its top-level tokens, honoring (), [], and
// string-literal nesting. Tokens end at a space and at an arithmetic
// operator: whitespace around an operator is insignificant (language.md
// "Template Blocks"), so `[a]*2` is the chain `[a] * 2`. A well-formed
// chain yields a token stream alternating operand / operator / operand.
// `tight` is true when some operator had no space on one of its sides.
function splitTopLevelTokens(expr: string): { tokens: string[]; tight: boolean } {
  const depths = structuralDepths(expr);
  const tokens: string[] = [];
  let tight = false;
  let current = '';
  const flush = () => {
    if (current) tokens.push(current);
    current = '';
  };
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i]!;
    if (depths[i] !== 0) {
      current += ch;
    } else if (ch === ' ') {
      flush();
    } else if (ARITH_OPS.has(ch) && !isPartOfToken(ch, current, tokens, expr[i + 1])) {
      flush();
      tokens.push(ch);
      if ((i > 0 && expr[i - 1] !== ' ') || (i < expr.length - 1 && expr[i + 1] !== ' ')) {
        tight = true;
      }
    } else {
      current += ch;
    }
  }
  flush();
  return { tokens, tight };
}

// An operator character that does not separate two operands: the sign of a
// negative number after another operator or at the start (`[a] * -1`), the
// sign of an exponent (`1e-5`), or a character of a single-quoted token —
// an impl extension outside the grammar, which never had structure.
function isPartOfToken(
  ch: string,
  current: string,
  tokens: string[],
  next: string | undefined,
): boolean {
  if (current.startsWith("'")) return true;
  const beforeDigit = next !== undefined && /[\d.]/.test(next);
  if (current === '') {
    const afterOperator = tokens.length === 0 || ARITH_OPS.has(tokens[tokens.length - 1]!);
    return ch === '-' && afterOperator && beforeDigit;
  }
  return (ch === '-' || ch === '+') && beforeDigit && EXPONENT_HEAD_RE.test(current);
}

// A token is a valid arithmetic operand when it is a recognized value
// shape — number, string literal, parenthesized group, `[Column]`,
// `Source[Column]`, reserved ref, or function call. Bare identifiers and
// malformed tokens are rejected so the caller falls through to existing
// single-operand handling rather than misclassifying as arithmetic.
function isArithOperand(tok: string): boolean {
  const t = tok.trim();
  if (t === '' || ARITH_OPS.has(t)) return false;
  if (NUMERIC_OPERAND_RE.test(t)) return true;
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) return true;
  if (t.startsWith('(') && t.endsWith(')')) return true;
  if (BRACKET_OPERAND_RE.test(t)) return true;
  if (SOURCE_BRACKET_RE.test(t)) return true;
  if (RESERVED_REF_RE.test(t)) return true;
  if (parseFunctionCall(t)) return true;
  return false;
}

// The structure of an expression, per grammar.ebnf: for each character,
// its parenthesis depth, or -1 when the character is text rather than
// structure — inside a `"..."` string literal or a `[...]` reference
// (delimiters included). A string literal has no escape sequences and a
// reference name runs to the next `]`, so an operator, quote, apostrophe,
// or parenthesis inside either one is part of that literal or name:
// `"a=b"`, `[R&D]`, `[Owner's Balance]`, `[1) Qty]`. A `(` reports the
// depth outside it and a `)` the depth it returns to, so a pair shares one
// depth.
function structuralDepths(s: string): number[] {
  return scanStructure(s).depths;
}

// The scan behind `structuralDepths`, plus whether every parenthesis has
// its pair. An unmatched `)` is reported at depth 0 rather than a negative
// one, so the characters after it are still read as top level.
function scanStructure(s: string): { depths: number[]; balanced: boolean } {
  const depths: number[] = new Array<number>(s.length);
  let depth = 0;
  let balanced = true;
  let closer: string | null = null;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (closer) {
      depths[i] = -1;
      if (ch === closer) closer = null;
    } else if (ch === '"' || ch === '[') {
      depths[i] = -1;
      closer = ch === '"' ? '"' : ']';
    } else if (ch === '(') {
      depths[i] = depth++;
    } else if (ch === ')') {
      if (depth === 0) {
        balanced = false;
        depths[i] = 0;
      } else {
        depths[i] = --depth;
      }
    } else {
      depths[i] = depth;
    }
  }
  return { depths, balanced: balanced && depth === 0 };
}

// True when `s` is a single parenthesized group — its opening `(` is
// closed only by the final `)`. `(a)+(b)` is NOT single-wrapped (depth
// hits 0 mid-string); `(a + b)` is.
function isSingleWrapped(s: string): boolean {
  if (!(s.startsWith('(') && s.endsWith(')'))) return false;
  const depths = structuralDepths(s);
  for (let i = 1; i < s.length; i++) {
    if (s[i] === ')' && depths[i] === 0) return i === s.length - 1;
  }
  return false;
}

// Split `expr` at each top-level `&` — one outside string literals,
// references, and parentheses. Returns a single part when there is none.
function splitTopLevelConcat(expr: string): string[] {
  const depths = structuralDepths(expr);
  const parts: string[] = [];
  let start = 0;
  for (let i = 0; i < expr.length; i++) {
    if (expr[i] === '&' && depths[i] === 0) {
      parts.push(expr.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(expr.slice(start));
  return parts;
}

function hasTopLevelConcat(expr: string): boolean {
  return expr.includes('&') && splitTopLevelConcat(expr).length > 1;
}

// Normalize a single arithmetic operand. normalizeValueArg strips a
// redundant outer paren pair and normalizes the interior, so a
// parenthesized sub-expression operand (`(a + b)` in `(a + b) * c`) is
// handled uniformly with every other operand shape.
function normalizeArithOperand(tok: string, columns: Set<string>): string {
  const t = tok.trim();
  // A parenthesized operand of an arithmetic chain is arithmetic itself:
  // the `(1-0.1)` of `[a]*(1-0.1)` is not unquoted text. A group joined
  // by `&` is a concatenation first, which normalizeValueArg handles.
  if (isSingleWrapped(t)) {
    let inner = t;
    while (isSingleWrapped(inner)) inner = inner.slice(1, -1).trim();
    if (!hasTopLevelConcat(inner)) {
      const arith = normalizeArith(inner, columns, true);
      if (arith) return arith;
    }
  }
  return normalizeValueArg(t, columns);
}

// True when `expr` holds a reference (`[Column]`, `Source[Column]`,
// `__config__[key]`) or a call to a known function outside its string
// literals. Unquoted text has neither.
function namesReferenceOrCall(expr: string): boolean {
  const bare = expr.replace(/"[^"]*"/g, '""');
  if (/\[[^\]\r\n]+\]/.test(bare)) return true;
  for (const m of bare.matchAll(/(?<![A-Za-z0-9_])([A-Za-z_][A-Za-z0-9_]*)\(/g)) {
    if (m[1]!.toUpperCase() in FUNCTION_ARITY) return true;
  }
  return false;
}

// The operands and operators of an arithmetic chain, or null when `expr` is
// not a well-formed multi-operand one. This reads the shape only — nothing
// is normalized — so it also answers "is this an arithmetic expression?".
//
// Unquoted text can be written with the same characters: a date
// (`2024-01-01`), a fraction (`1/2`), a phone number (`(02)-555-0100`). A
// chain with no space around an operator is therefore arithmetic only when
// it names a reference or calls a function, which such text does not — or
// when `inArith` says it is a parenthesized operand of a chain that does.
function parseArithChain(
  expr: string,
  inArith = false,
): { operands: string[]; ops: string[] } | null {
  const { tokens, tight } = splitTopLevelTokens(expr);
  if (tokens.length < 3 || tokens.length % 2 === 0) return null;
  if (tight && !inArith && !namesReferenceOrCall(expr)) return null;
  const operands: string[] = [];
  const ops: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    if (i % 2 === 0) {
      if (!isArithOperand(tokens[i]!)) return null;
      operands.push(tokens[i]!);
    } else {
      if (!ARITH_OPS.has(tokens[i]!)) return null;
      ops.push(tokens[i]!);
    }
  }
  return { operands, ops };
}

// Issue #52: precedence- and associativity-correct arithmetic. Returns a
// fully-parenthesized prefix expression `(fn left right)`, or null when
// `expr` is not a well-formed multi-operand arithmetic chain (callers
// then fall through to single-operand handling). `*`/`/` bind tighter
// than `+`/`-`, and same-precedence operators are LEFT-associative:
// `a / b * c` is `(a / b) * c`, not `a / (b * c)`.
function normalizeArith(expr: string, columns: Set<string>, inArith = false): string | null {
  const chain = parseArithChain(expr, inArith);
  if (!chain) return null;
  const { operands, ops } = chain;
  // Pass 1: fold the tighter-binding `*` / `/` left-to-right into their
  // operands, leaving a sequence of additive terms separated by `+`/`-`.
  const terms: string[] = [];
  const termOps: string[] = [];
  let acc = normalizeArithOperand(operands[0]!, columns);
  for (let k = 0; k < ops.length; k++) {
    const rhs = normalizeArithOperand(operands[k + 1]!, columns);
    const op = ops[k]!;
    if (op === '*' || op === '/') {
      acc = `(${OP_FUNCS[op]} ${acc} ${rhs})`;
    } else {
      terms.push(acc);
      termOps.push(op);
      acc = rhs;
    }
  }
  terms.push(acc);
  // Pass 2: fold `+` / `-` across the additive terms, left-to-right.
  let result = terms[0]!;
  for (let k = 0; k < termOps.length; k++) {
    result = `(${OP_FUNCS[termOps[k]!]} ${result} ${terms[k + 1]!})`;
  }
  return result;
}

function normalizeOperand(op: string, columns: Set<string>): string {
  void columns;
  // ADR-0012: Source[Column] in row context — emits a tagged form so
  // template-eval can verify it matches the active source at runtime.
  const sourced = op.match(SOURCE_BRACKET_RE);
  if (sourced) return `(sourceCell "${sourced[1]}" "${sourced[2].trim()}")`;
  const bracket = op.match(BRACKET_OPERAND_RE);
  if (bracket) return `(index . "${bracket[1].trim()}")`;
  return op;
}

function normalizeCondition(cond: string, columns: Set<string>): string {
  // H1 (review followup): a condition can itself be a function call
  // (e.g., IFS(ISBLANK([X]), ...)) — route through the function-call
  // path first so nested calls get recursively normalized. Without
  // this, the raw token would fall through as a literal and the
  // runtime would treat the non-empty string as truthy.
  // #128: a condition that is an aggregate (`IF(SUM([Amount]), ...)`) takes
  // the row-set normalization, not the generic call path.
  if (isAggregateExpression(cond)) return normalizeAggregate(cond);
  const call = parseFunctionCall(cond.trim());
  if (call) return normalizeFunctionCall(call.name, call.args, columns);

  // #130: a redundant outer paren pair around the whole condition.
  if (isSingleWrapped(cond.trim())) {
    return normalizeCondition(cond.trim().slice(1, -1), columns);
  }

  const cmp = findTopLevelComparison(cond);
  if (cmp) {
    const left = normalizeConditionOperand(cond.slice(0, cmp.index), columns);
    const right = normalizeConditionOperand(cond.slice(cmp.index + cmp.infix.length), columns);
    return `${cmp.fn} ${left} ${right}`;
  }
  return normalizeConditionOperand(cond, columns);
}

// Compound operators MUST precede any single character they overlap
// (`=`, `>`, `<`), so `[a] >= 0` matches `>=` rather than `>`. The
// single-char `=` is the spec equality operator (per language.md
// "Operators"); `==` is kept as an impl-only tolerance so existing
// TS-impl-flavored templates continue working, but ports MAY accept `=`
// only.
const COMPARISON_OPS: [string, string][] = [
  ['!=', 'ne'],
  ['>=', 'ge'],
  ['<=', 'le'],
  ['==', 'eq'],
  ['>', 'gt'],
  ['<', 'lt'],
  ['=', 'eq'],
];

// #130: locate the comparison operator of `compare_expr` (grammar.ebnf) —
// the first one outside string literals, parentheses, and brackets. An
// operator character inside `"a=b"`, a nested call, or a `[Column]` name
// is not the condition's operator.
//
// #141: the operator is the whole run of operator characters there, so
// `<>`, `=>`, `=<` and `><` are read as one operator and rejected, as
// `@filter` rejects them (#132), instead of as `<` with `> 10` for its
// right operand, which fixed the condition to one branch.
function findTopLevelComparison(cond: string): { index: number; infix: string; fn: string } | null {
  const depths = structuralDepths(cond);
  for (let i = 0; i < cond.length; i++) {
    if (depths[i] !== 0) continue;
    if (!COMPARISON_OPS.some(([infix]) => cond.startsWith(infix, i))) continue;
    const start = i > 0 && cond[i - 1] === '!' ? i - 1 : i;
    const run = /^[!<>=]+/.exec(cond.slice(start))![0];
    const op = COMPARISON_OPS.find(([infix]) => infix === run);
    if (!op) throw unsupportedComparison(run, cond);
    return { index: start, infix: op[0], fn: op[1] };
  }
  return null;
}

/** What an author who wrote an operator outside the grammar likely meant. */
const COMPARISON_HINTS: Record<string, string> = { '<>': '!=', '=>': '>=', '=<': '<=' };

function unsupportedComparison(run: string, cond: string) {
  const hint = COMPARISON_HINTS[run];
  return xtlError(
    'xl3/eval/unsupported-syntax',
    `Unsupported comparison operator "${run}" in the condition "${cond.trim()}": ` +
      `the comparison operators are =, !=, >, <, >= and <=` +
      (hint ? `; for this one write "${hint}"` : ''),
  );
}

// #130: a comparison operand is an `arith_expr` — arithmetic, a function
// call, or a single value — so it takes the same normalization as any
// other value argument.
function normalizeConditionOperand(operand: string, columns: Set<string>): string {
  const o = operand.trim();
  // Unquoted text and bare column names (`[Unit] = Rate(USD)`, `R&D > 1`)
  // are compared as written, as they always were: only an operand that is
  // unmistakably an expression is evaluated.
  if (!isEvaluable(o, columns)) return normalizeOperand(o, columns);
  return normalizeValueArg(o, columns);
}

/** Extract column names referenced in an expression. */
export function extractColumnRefs(expr: string): string[] {
  const refs: string[] = [];
  const seen = new Set<string>();

  let m: RegExpExecArray | null;
  const reB = new RegExp(BRACKET_FIELD_RE.source, 'g');
  while ((m = reB.exec(expr)) !== null) {
    const field = m[1].trim();
    if (!seen.has(field)) {
      refs.push(field);
      seen.add(field);
    }
  }

  return refs;
}

// ADR-0024: arity table for user-facing functions. The normalizer
// validates against this table — any known name with wrong arity
// raises `xl3/eval/arity-mismatch` early. Unknown function names
// pass through unchanged so impl-specific extensions still work.
export const FUNCTION_ARITY: Record<string, { min: number; max: number }> = {
  IF: { min: 3, max: 3 },
  IFEMPTY: { min: 2, max: 2 },
  IFBLANK: { min: 2, max: 2 },
  IFERROR: { min: 2, max: 2 },
  IFS: { min: 2, max: Infinity },
  ROUND: { min: 2, max: 2 },
  ABS: { min: 1, max: 1 },
  TEXT: { min: 2, max: 2 },
  ROW: { min: 0, max: 0 },
  TODAY: { min: 0, max: 0 },
  XLOOKUP: { min: 3, max: 4 },
  SUM: { min: 1, max: 1 },
  AVERAGE: { min: 1, max: 1 },
  AVG: { min: 1, max: 1 },
  MIN: { min: 1, max: 1 },
  MAX: { min: 1, max: 1 },
  COUNT: { min: 0, max: 1 },
  CONCAT: { min: 1, max: Infinity },
  // ADR-0019 amendment
  YEAR: { min: 1, max: 1 },
  MONTH: { min: 1, max: 1 },
  DAY: { min: 1, max: 1 },
  EOMONTH: { min: 2, max: 2 },
  EDATE: { min: 2, max: 2 },
  DATEDIF: { min: 3, max: 3 },
  // ADR-0039
  HYPERLINK: { min: 2, max: 2 },
  // ADR-0044
  UPPER: { min: 1, max: 1 },
  LOWER: { min: 1, max: 1 },
  TRIM: { min: 1, max: 1 },
  DATE: { min: 3, max: 3 },
  // ADR-0047
  ISBLANK: { min: 1, max: 1 },
};

function checkArity(name: string, args: string[]): void {
  const upper = name.toUpperCase();
  const arity = FUNCTION_ARITY[upper];
  if (!arity) return; // unknown function — passes through
  if (args.length < arity.min || args.length > arity.max) {
    const expected =
      arity.min === arity.max
        ? `${arity.min}`
        : arity.max === Infinity
          ? `${arity.min} or more`
          : `${arity.min} or ${arity.max}`;
    throw xtlError(
      'xl3/eval/arity-mismatch',
      `${upper}: expected ${expected} argument${arity.max === 1 ? '' : 's'}, got ${args.length}`,
    );
  }
  // IFS takes condition/value pairs. Check the authored argument count
  // before normalization can split a condition into multiple eval tokens.
  if (upper === 'IFS' && args.length % 2 !== 0) {
    throw xtlError(
      'xl3/eval/arity-mismatch',
      `IFS: expected an even number of arguments (condition, value pairs), got ${args.length}`,
    );
  }
}

function normalizeFunctionCall(name: string, args: string[], columns: Set<string>): string {
  checkArity(name, args);
  const upper = name.toUpperCase();
  if (upper === 'ROW' && args.length === 0) {
    return '__ROW__';
  }
  if (upper === 'TODAY' && args.length === 0) {
    // Keep the call distinct from a bare group key named TODAY.
    return 'TODAY()';
  }
  if (upper === 'IF' && args.length === 3) {
    return `IF (${normalizeCondition(args[0], columns)}) ${normalizeValueArg(args[1], columns)} ${normalizeValueArg(args[2], columns)}`;
  }
  if (upper === 'XLOOKUP' && (args.length === 3 || args.length === 4)) {
    return normalizeXlookup(args, columns);
  }
  if ((upper === 'IFEMPTY' || upper === 'IFBLANK') && args.length === 2) {
    return `IFEMPTY ${normalizeValueArg(args[0], columns)} ${normalizeValueArg(args[1], columns)}`;
  }
  if (upper === 'ROUND' && args.length === 2) {
    return `ROUND ${normalizeValueArg(args[0], columns)} ${normalizeValueArg(args[1], columns)}`;
  }
  if (upper === 'ABS' && args.length === 1) {
    return `ABS ${normalizeValueArg(args[0], columns)}`;
  }
  if (upper === 'TEXT' && args.length === 2) {
    return `TEXT ${normalizeValueArg(args[0], columns)} ${normalizeValueArg(args[1], columns)}`;
  }
  if (upper === 'CONCAT' && args.length > 0) {
    return `concat ${args.map((a) => normalizeValueArg(a, columns)).join(' ')}`;
  }
  // ADR-0044: IFS odd-indexed args are conditions (need comparison-op
  // normalization); even-indexed are values.
  if (upper === 'IFS' && args.length >= 2 && args.length % 2 === 0) {
    const pairs: string[] = [];
    for (let i = 0; i < args.length; i += 2) {
      pairs.push(`(${normalizeCondition(args[i]!, columns)})`);
      pairs.push(normalizeValueArg(args[i + 1]!, columns));
    }
    return `IFS ${pairs.join(' ')}`;
  }
  return `${name} ${args.map((a) => normalizeValueArg(a, columns)).join(' ')}`;
}

function normalizeValueArg(arg: string, columns: Set<string>): string {
  const a = arg.trim();
  // Issue #52: a value arg wrapped in redundant parens (`IF(c, ([a] + [b]),
  // 0)`) — strip one outer pair and normalize the interior, then it flows
  // back as a properly wrapped node.
  if (isSingleWrapped(a)) return normalizeValueArg(a.slice(1, -1).trim(), columns);
  // #128: an aggregate nested in another call or an arithmetic chain takes
  // the same row-set normalization as a top-level aggregate.
  if (isAggregateExpression(a)) return `(${normalizeAggregate(a)})`;
  const call = parseFunctionCall(a);
  if (call) return `(${normalizeFunctionCall(call.name, call.args, columns)})`;
  if (hasTopLevelConcat(a)) return `(${normalizeConcatenation(a, columns)})`;
  // normalizeArith already returns a parenthesized node, suitable as an
  // argument verbatim.
  const arith = normalizeArith(a, columns);
  if (arith) return arith;
  return normalizeOperand(a, columns);
}

function parseFunctionCall(expr: string): { name: string; args: string[] } | null {
  const m = expr.match(/^([A-Za-z_][A-Za-z0-9_]*)\((.*)\)$/s);
  if (!m) return null;
  // The final `)` must close the call's own `(`. `ABS([a]) + ABS([b])`
  // starts with a name and ends with `)`, but it is an arithmetic chain,
  // not one call whose argument is `[a]) + ABS([b]`.
  if (!isSingleWrapped(expr.slice(m[1].length))) return null;
  return { name: m[1], args: splitCommaArgs(m[2]) };
}

export function splitCommaArgs(s: string): string[] {
  const depths = structuralDepths(s);
  const args: string[] = [];
  let current = '';
  for (let i = 0; i < s.length; i++) {
    if (s[i] === ',' && depths[i] === 0) {
      args.push(current.trim());
      current = '';
    } else {
      current += s[i];
    }
  }
  if (current.trim() || s.trim()) args.push(current.trim());
  return args;
}
