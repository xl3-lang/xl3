import type ExcelJS from 'exceljs';
import type JSZip from 'jszip';
import { firstCellOf } from './range-extension.js';

/**
 * Conditional formatting rules that ExcelJS 4.4 reads but cannot write
 * (#217). Its rule writer has no branch for `beginsWith`, `endsWith`,
 * `notContainsText`, `duplicateValues` or `uniqueValues` and writes
 * nothing for them, so a template's rule of those types vanished from
 * the output, against ADR-0036 row 2. It also drops the `text` attribute
 * of every text rule on read, and writes `containsText` without it.
 *
 * Around each write, every such rule is held: it is replaced by an
 * `expression` rule with the same style and priority whose formula is a
 * marker, so ExcelJS allocates its `dxfId` and priority as for any rule.
 * The original rules go back into the model once the write is done, and
 * {@link restoreHeldRules} writes each one over its marker in the sheet
 * XML with the `dxfId` and priority that ExcelJS gave the marker.
 */

/** A rule as ExcelJS holds it in a worksheet's `conditionalFormattings`. */
interface ModelRule {
  type?: string;
  operator?: string;
  text?: string;
  formulae?: unknown[];
  style?: unknown;
  priority?: number;
}

interface ModelElement {
  ref?: string;
  rules?: ModelRule[];
}

/** A rule held out of one write, with the range it was written for. */
export interface HeldRule {
  rule: ModelRule;
  ref: string | undefined;
}

/** The operator attribute Excel writes for each text rule type. */
const TEXT_OPERATORS: Record<string, string> = {
  containsText: 'containsText',
  notContainsText: 'notContains',
  beginsWith: 'beginsWith',
  endsWith: 'endsWith',
};

const UNWRITTEN_TYPES = new Set([
  'beginsWith',
  'endsWith',
  'notContainsText',
  'duplicateValues',
  'uniqueValues',
]);

function needsHolding(rule: ModelRule): boolean {
  if (UNWRITTEN_TYPES.has(rule.type ?? '')) return true;
  // A plain `containsText` rule is written, but without its text. Only one
  // read from a file (with a formula) is taken over: one built through the
  // ExcelJS API has a text and no formula, and ExcelJS derives the formula.
  return (
    rule.type === 'containsText' &&
    rule.operator === 'containsText' &&
    typeof rule.formulae?.[0] === 'string'
  );
}

const marker = (index: number) => `__xl3_cf_rule_${index}__`;
const MARKED_RULE = /<cfRule\b([^>]*)><formula>__xl3_cf_rule_(\d+)__<\/formula><\/cfRule>/g;

/**
 * Writes `workbook` with every rule that ExcelJS cannot write held out of
 * it. The buffer holds a marker rule in place of each held rule until
 * {@link restoreHeldRules} runs on it. The workbook's model is unchanged
 * afterwards, even if the write fails.
 */
export async function writeHoldingRules(
  workbook: ExcelJS.Workbook,
): Promise<{ buffer: ExcelJS.Buffer; held: HeldRule[] }> {
  const held: HeldRule[] = [];
  const undo: (() => void)[] = [];
  for (const sheet of workbook.worksheets) {
    const elements = (sheet as unknown as { conditionalFormattings?: ModelElement[] })
      .conditionalFormattings;
    for (const cf of elements ?? []) {
      const rules = cf.rules ?? [];
      rules.forEach((rule, i) => {
        if (!needsHolding(rule)) return;
        rules[i] = {
          type: 'expression',
          formulae: [marker(held.length)],
          style: rule.style,
          priority: rule.priority,
        };
        held.push({ rule, ref: cf.ref });
        undo.push(() => {
          rules[i] = rule;
        });
      });
    }
  }
  try {
    return { buffer: await workbook.xlsx.writeBuffer(), held };
  } finally {
    for (const restore of undo) restore();
  }
}

/** Writes each held rule over its marker in the worksheets of `zip`. */
export async function restoreHeldRules(zip: JSZip, held: HeldRule[]): Promise<void> {
  if (held.length === 0) return;
  let restored = 0;
  for (const part of zip.file(/^xl\/worksheets\/[^/]+\.xml$/)) {
    const xml = await part.async('string');
    if (!xml.includes('__xl3_cf_rule_')) continue;
    zip.file(
      part.name,
      xml.replace(MARKED_RULE, (_m, attributes: string, index: string) => {
        const entry = held[Number(index)];
        if (!entry) throw new Error(`xl3 internal: no held rule ${index}`);
        restored++;
        return ruleXml(entry, attribute(attributes, 'dxfId'), attribute(attributes, 'priority'));
      }),
    );
  }
  if (restored !== held.length) {
    throw new Error(
      `xl3 internal: ${held.length - restored} conditional format rule(s) not written`,
    );
  }
}

function attribute(attributes: string, name: string): string | undefined {
  return new RegExp(`\\b${name}="([^"]*)"`).exec(attributes)?.[1];
}

/** The `<cfRule>` element for a held rule, attributes in schema order. */
function ruleXml({ rule, ref }: HeldRule, dxfId?: string, priority?: string): string {
  const type = rule.type!;
  const operator = TEXT_OPERATORS[type] && (rule.operator ?? TEXT_OPERATORS[type]);
  const formulae = (rule.formulae ?? []).filter((f): f is string => typeof f === 'string');
  const text = operator ? (rule.text ?? derivedText(type, formulae[0], ref)) : undefined;
  const attributes = Object.entries({ type, dxfId, priority, operator, text })
    .filter(([, value]) => value !== undefined)
    .map(([name, value]) => ` ${name}="${escapeXml(value!).replace(/"/g, '&quot;')}"`)
    .join('');
  if (formulae.length === 0) return `<cfRule${attributes}/>`;
  const body = formulae.map((f) => `<formula>${escapeXml(f)}</formula>`).join('');
  return `<cfRule${attributes}>${body}</cfRule>`;
}

const LITERAL = '("(?:[^"]|"")*")';

/**
 * The rule's text, read back from the formula Excel derives from it for
 * the range's first cell (ExcelJS does not keep the attribute). A formula
 * of any other shape gives no text: the attribute is optional, and the
 * formula alone decides what the rule formats.
 */
function derivedText(type: string, formula: string | undefined, ref: string | undefined) {
  const cell = ref === undefined ? undefined : firstCellOf(ref);
  if (formula === undefined || cell === undefined) return undefined;
  const shapes: Record<string, string> = {
    containsText: `NOT\\(ISERROR\\(SEARCH\\(${LITERAL},${cell}\\)\\)\\)`,
    notContainsText: `ISERROR\\(SEARCH\\(${LITERAL},${cell}\\)\\)`,
    beginsWith: `LEFT\\(${cell},LEN\\(${LITERAL}\\)\\)=${LITERAL}`,
    endsWith: `RIGHT\\(${cell},LEN\\(${LITERAL}\\)\\)=${LITERAL}`,
  };
  const match = shapes[type] && new RegExp(`^${shapes[type]}$`).exec(formula);
  if (!match || (match[2] !== undefined && match[2] !== match[1])) return undefined;
  return match[1]!.slice(1, -1).replace(/""/g, '"');
}

function escapeXml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
