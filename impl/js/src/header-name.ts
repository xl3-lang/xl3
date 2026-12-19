/**
 * The column name a source header cell gives (ADR-0041, amendment
 * 2026-05-22): each run of line ends (CRLF, CR or LF, Excel's Alt+Enter)
 * becomes one space, then the name is trimmed. A header `"단위:\n원"` names
 * the column `단위: 원`. Spaces are not otherwise collapsed.
 *
 * The .xlsx reader, the JSON reader and validation all name columns
 * through this, so a template finds the same column from either source and
 * duplicate, empty and reserved names are checked on the same name (#158).
 */
export function headerName(text: string): string {
  return text.replace(/[\r\n]+/g, ' ').trim();
}
