import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import ExcelJS from 'exceljs';
import JSZip from 'jszip';

const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const DATE_MESSAGE = 'Value cannot be coerced to a date for cell format "yyyy-mm-dd": -';
const NUMBER_MESSAGE = 'Value cannot be coerced to a number for cell format "0.00": N/A';
const DATE_LOCATION = 'sheet "Report" cell A1 column "Date"';
const NUMBER_LOCATION = 'sheet "Report" cell B1 column "Amount"';

async function sourceBuffer(rows, includeOptional = false) {
  const workbook = new ExcelJS.Workbook();
  workbook
    .addWorksheet('Data')
    .addRows([['Region', 'Date', 'Amount', ...(includeOptional ? ['Optional'] : [])], ...rows]);
  return Buffer.from(await workbook.xlsx.writeBuffer());
}

async function templateBuffer(grouped = false) {
  const workbook = new ExcelJS.Workbook();
  workbook.addWorksheet('__config__').addRows([
    ['source_sheet', 'Data'],
    ['source_table', '1'],
    ['output_file_pattern', grouped ? '{{ Region }}.xlsx' : 'warning-report.xlsx'],
  ]);
  const sheet = workbook.addWorksheet('Report');
  sheet.addRow(['{{ [Date] }}', '{{ [Amount] }}']);
  sheet.getCell('A1').numFmt = 'yyyy-mm-dd';
  sheet.getCell('B1').numFmt = '0.00';
  if (grouped) {
    // Preview still diagnoses this reference, but the empty filtered block
    // never evaluates it, allowing conversion to succeed without Optional.
    workbook
      .addWorksheet('Unused')
      .addRows([['{{ @filter [Region] = "Never" }}'], ['{{ [Optional] }}']]);
  }
  return Buffer.from(await workbook.xlsx.writeBuffer());
}

async function upload(page, raw, template) {
  const inputs = page.locator('input[type="file"]');
  await inputs
    .nth(0)
    .setInputFiles({ name: 'warning-data.xlsx', mimeType: XLSX_MIME, buffer: raw });
  if (template) {
    await inputs
      .nth(1)
      .setInputFiles({ name: 'warning-template.xlsx', mimeType: XLSX_MIME, buffer: template });
    // The surrounding suite can serve a sample with __inputs__. These
    // templates have none, so wait for the upload to clear its old controls.
    await page.getByRole('group', { name: 'Template inputs', exact: true }).waitFor({
      state: 'detached',
    });
  }
}

async function runAndDownload(page, filename, outputCount = 1) {
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: 'Run and download', exact: true }).click(),
  ]);
  assert.equal(download.suggestedFilename(), filename);
  assert.equal(await download.failure(), null, 'conversion download should succeed');
  const downloadPath = await download.path();
  assert.ok(downloadPath, 'conversion download has no local path');
  const status =
    outputCount === 1
      ? `Downloaded ${filename}.`
      : `Downloaded ${outputCount} files as xl3-outputs.zip.`;
  await page.getByRole('status').filter({ hasText: status }).waitFor();
  return readFile(downloadPath);
}

async function assertReport(data, expectedRows, label) {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(data);
  const sheet = workbook.getWorksheet('Report');
  assert.ok(sheet, `${label}: Report sheet is missing`);
  assert.equal(sheet.rowCount, expectedRows.length, `${label}: unexpected rendered row count`);
  expectedRows.forEach(([date, amount], index) => {
    const row = index + 1;
    assert.deepEqual(sheet.getCell(`A${row}`).value, date, `${label}: A${row} value`);
    assert.equal(sheet.getCell(`B${row}`).value, amount, `${label}: B${row} value`);
    assert.equal(sheet.getCell(`A${row}`).numFmt, 'yyyy-mm-dd', `${label}: A${row} format`);
    assert.equal(sheet.getCell(`B${row}`).numFmt, '0.00', `${label}: B${row} format`);
  });
}

async function readWarnings(page) {
  const section = page
    .locator('section')
    .filter({ has: page.getByRole('heading', { name: 'Warnings', exact: true }) });
  await section.waitFor({ state: 'visible' });
  return section.getByRole('listitem').evaluateAll((items) =>
    items.map((item) => ({
      filename: item.querySelector('strong')?.textContent.trim() ?? null,
      location: item.querySelector('span')?.textContent.trim() ?? null,
      text: item.textContent,
    })),
  );
}

function assertWarning(warnings, filename, location, message) {
  const matches = warnings.filter(
    (warning) =>
      warning.filename === (filename ? `${filename}:` : null) && warning.text.includes(message),
  );
  assert.equal(matches.length, 1, `${filename ?? 'preview'}: expected exactly one ${message}`);
  assert.equal(matches[0].location, `${location} ·`, 'warning location should be visible');
}

async function assertArchive(data, expectedFiles) {
  const zip = await JSZip.loadAsync(data);
  const filenames = Object.values(zip.files)
    .filter((entry) => !entry.dir)
    .map((entry) => entry.name)
    .sort();
  assert.deepEqual(filenames, Object.keys(expectedFiles).sort());
  for (const [filename, rows] of Object.entries(expectedFiles)) {
    await assertReport(await zip.file(filename).async('nodebuffer'), rows, filename);
  }
}

// Exercise warnings through actual uploads, React state, and downloaded files.
export async function checkConversionWarnings(browser, baseUrl, pageErrors) {
  const context = await browser.newContext({ acceptDownloads: true });
  try {
    const page = await context.newPage();
    page.on('pageerror', (error) => pageErrors.push(String(error)));
    await page.goto(`${baseUrl}/try`, { waitUntil: 'networkidle' });

    await upload(
      page,
      await sourceBuffer([
        ['East', '-', 'N/A'],
        ['East', '2026-12-09', '1,234.50'],
      ]),
      await templateBuffer(),
    );
    const single = await runAndDownload(page, 'warning-report.xlsx');
    await assertReport(
      single,
      [
        ['-', 'N/A'],
        [new Date('2026-12-09T00:00:00Z'), 1234.5],
      ],
      'warning-report.xlsx',
    );
    const singleWarnings = await readWarnings(page);
    assert.equal(singleWarnings.length, 2);
    assertWarning(singleWarnings, 'warning-report.xlsx', DATE_LOCATION, DATE_MESSAGE);
    assertWarning(singleWarnings, 'warning-report.xlsx', NUMBER_LOCATION, NUMBER_MESSAGE);

    await upload(
      page,
      await sourceBuffer([
        ['bad/name', '-', 'N/A'],
        ['West', '-', 'N/A'],
      ]),
      await templateBuffer(true),
    );
    const multiple = await runAndDownload(page, 'xl3-outputs.zip', 2);
    await assertArchive(multiple, {
      'bad_name.xlsx': [['-', 'N/A']],
      'West.xlsx': [['-', 'N/A']],
    });
    const warnings = await readWarnings(page);
    assert.equal(
      warnings.length,
      6,
      'four cell warnings, one filename warning, one preview warning',
    );
    for (const filename of ['bad_name.xlsx', 'West.xlsx']) {
      // Both files have identical messages AND locations. Deduplication must
      // retain the distinct output-file context, not collapse these pairs.
      assertWarning(warnings, filename, DATE_LOCATION, DATE_MESSAGE);
      assertWarning(warnings, filename, NUMBER_LOCATION, NUMBER_MESSAGE);
    }
    const sanitized = 'Output filename "bad/name.xlsx" sanitized to "bad_name.xlsx"';
    assert.equal(
      warnings.filter((warning) => warning.text.includes(sanitized)).length,
      1,
      'preview and output filename warnings should appear once',
    );
    assertWarning(warnings, 'bad_name.xlsx', 'bad_name.xlsx', sanitized);
    assertWarning(warnings, null, 'cell:Unused!A2', 'Source column "Optional" is missing');

    // Keep the same page and template. Fresh source data resolves every
    // warning, including the preview-only missing column and invalid name.
    await upload(
      page,
      await sourceBuffer(
        [
          ['East', '2026-12-09', '1,234.50', 'available'],
          ['West', '2026-12-10', '42', 'available'],
        ],
        true,
      ),
    );
    const valid = await runAndDownload(page, 'xl3-outputs.zip', 2);
    await assertArchive(valid, {
      'East.xlsx': [[new Date('2026-12-09T00:00:00Z'), 1234.5]],
      'West.xlsx': [[new Date('2026-12-10T00:00:00Z'), 42]],
    });
    assert.equal(
      await page.getByRole('heading', { name: 'Warnings', exact: true }).count(),
      0,
      'a successful warning-free rerun should remove the previous warning section',
    );
    console.log(
      'PASS /try fallback downloads, warning filenames/locations, multi-file identity, preview deduplication, and warning-free rerun',
    );
  } finally {
    await context.close();
  }
}
