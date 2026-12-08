#!/usr/bin/env node
// Rebuild the downloadable Node.js/JSON guide example from its checked-in
// inputs. Run after `npm run build`; the consumer script uses the workspace
// package exactly as a reader uses the published package.

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import { BUILD_DATE, writeDeterministicXlsx } from '../../scripts/deterministic-xlsx.mjs';

const run = promisify(execFile);
const website = join(dirname(fileURLToPath(import.meta.url)), '..');
const assets = join(website, 'static', 'downloads', 'nodejs-json-excel-template');
const outputName = 'customer-renewal-report.xlsx';
const template = new ExcelJS.Workbook();
await template.xlsx.readFile(join(website, 'static', 'playground-samples', 'sample-template.xlsx'));
template.getWorksheet('Renewal Report').getCell('A2').value =
  'JSON supplies the data. Edit this workbook to change the report layout.';
await writeDeterministicXlsx(template, join(assets, 'template.xlsx'));

const staging = await mkdtemp(join(tmpdir(), 'xl3-json-template-guide-'));
try {
  await copyFile(join(assets, 'template.xlsx'), join(staging, 'template.xlsx'));
  await copyFile(join(assets, 'customers.json'), join(staging, 'customers.json'));
  await run(process.execPath, [join(assets, 'generate.mjs')], { cwd: staging });

  const output = new ExcelJS.Workbook();
  const outputPath = join(staging, 'output', outputName);
  await output.xlsx.readFile(outputPath);
  assert.deepEqual(
    output.worksheets.map((sheet) => sheet.name),
    ['Renewal Report'],
  );
  const report = output.getWorksheet('Renewal Report');
  assert.equal(report.getCell('B3').value, 5);
  assert.equal(report.rowCount, 11);
  const customers = JSON.parse(await readFile(join(assets, 'customers.json'), 'utf8'));
  for (const [index, customer] of customers.entries()) {
    const row = report.getRow(7 + index);
    assert.deepEqual(row.values.slice(1), [
      customer.account,
      customer.region,
      customer.renewal,
      customer.owner,
      customer.renewal > 10000 ? 'Priority' : 'Standard',
    ]);
    assert.equal(row.getCell(3).numFmt, '#,##0');
  }
  assert.deepEqual(report.model.merges, ['A1:E1', 'A2:E2']);
  await copyFile(outputPath, join(assets, outputName));
} finally {
  await rm(staging, { recursive: true, force: true });
}

const zip = new JSZip();
for (const name of ['template.xlsx', 'customers.json', 'generate.mjs', outputName]) {
  zip.file(name, await readFile(join(assets, name)), { date: BUILD_DATE });
}
zip.file(
  'README.txt',
  'Node.js 22 or later. Run these commands in the extracted directory:\n\n' +
    'npm init -y\n' +
    'npm install @xl3-lang/xl3@1.0.0-rc.3\n' +
    'node generate.mjs\n\n' +
    `The generated file is output/${outputName}.\n` +
    `The bundled ${outputName} is a reference output from the same sample data.\n`,
  { date: BUILD_DATE },
);
await writeFile(
  join(assets, 'example.zip'),
  await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }),
);
console.log('Built and verified the JSON template guide downloads:', assets);
