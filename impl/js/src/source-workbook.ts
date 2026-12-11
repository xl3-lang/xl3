import ExcelJS from 'exceljs';
import JSZip from 'jszip';

/** Load source values without letting a display format override a typed cache. */
export async function loadSourceWorkbook(buffer: ArrayBuffer): Promise<ExcelJS.Workbook> {
  const zip = await JSZip.loadAsync(buffer);
  let changed = false;
  for (const part of zip.file(/^xl\/worksheets\/[^/]+\.xml$/)) {
    const xml = await part.async('string');
    const patched = xml.replace(
      /<c\b(?![^>]*\/\s*>)([^>]*)>([\s\S]*?)<\/c>/g,
      (cell, attributes: string, contents: string) => {
        // ExcelJS 4.x applies date styles to *every* formula result, including
        // strings, errors, and Booleans. Only numeric caches can be date serials.
        // Source styles are not rendered, so omit this cell's style at the input
        // boundary instead of trying to reconstruct an already-corrupted result.
        // Numeric/date caches retain their styles and workbook date system.
        if (!/\bt\s*=\s*(["'])(?:str|e|b)\1/.test(attributes) || !/<f(?:\s|>)/.test(contents)) {
          return cell;
        }
        const unstyled = attributes.replace(/\s+s\s*=\s*(["'])[^"']*\1/, '');
        return `<c${unstyled}>${contents}</c>`;
      },
    );
    if (patched !== xml) {
      zip.file(part.name, patched);
      changed = true;
    }
  }
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(changed ? await zip.generateAsync({ type: 'arraybuffer' }) : buffer);
  return workbook;
}
