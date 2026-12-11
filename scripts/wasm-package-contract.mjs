// Run from the isolated package-smoke consumer, where xl3-wasm@0.2.1 is
// actually installed. Its successful import must not alter auto output.
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import ExcelJS from 'exceljs';
import { convert, getEngineInfo, preview, readTemplateInputs } from '@xl3-lang/xl3';
import * as legacy from 'xl3-wasm';

assert.equal(typeof legacy.convert, 'function');
assert.equal(legacy.xl3Compatibility, undefined);
const source = new ExcelJS.Workbook();
source.addWorksheet('Data').addRows([
  ['Customer', 'Amount'],
  ['A', 100],
  ['B', 200],
]);
const sourceBytes = await source.xlsx.writeBuffer();
for (const threshold of [0, 150, 1000]) {
  const template = new ExcelJS.Workbook();
  template.addWorksheet('__config__').addRow(['source_sheet', 'Data']);
  template
    .addWorksheet('Report')
    .addRows([
      ['{{ @filter [Amount] > ' + threshold + ' }}'],
      ['{{ [Customer] }}', '{{ [Amount] }}'],
      ['Total', '{{ SUM([Amount]) }}'],
    ]);
  const templateBytes = await template.xlsx.writeBuffer();
  const expected = await convert(templateBytes, sourceBytes, { engine: 'js' });
  const actual = await convert(templateBytes, sourceBytes);
  assert.deepEqual(actual, expected);
  if (threshold === 150) {
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(actual[0].data);
    assert.equal(workbook.getWorksheet('Report').getCell('B2').value, 200);
  }
  // This diagnostic proves the package loaded; a missing/load-failed module
  // produces a different error and must not make this regression pass.
  await assert.rejects(
    convert(templateBytes, sourceBytes, { engine: 'wasm' }),
    /compatibility profile/,
  );
  await assert.rejects(
    preview(templateBytes, sourceBytes, { engine: 'wasm' }),
    /compatibility profile/,
  );
  await assert.rejects(
    readTemplateInputs(templateBytes, { engine: 'wasm' }),
    /compatibility profile/,
  );
  assert.deepEqual(await readTemplateInputs(templateBytes), []);
}
assert.equal((await getEngineInfo()).backend, 'js');

const fixtures = process.argv[2];
const emptyCases = (await readdir(fixtures)).filter((name) => /^17[5-9]-/.test(name));
assert.equal(emptyCases.length, 5);
for (const fixture of emptyCases) {
  const template = await readFile(join(fixtures, fixture, 'template.xlsx'));
  const data = await readFile(join(fixtures, fixture, 'data.xlsx'));
  assert.deepEqual(
    await convert(template, data, { engine: 'auto' }),
    await convert(template, data, { engine: 'js' }),
    fixture,
  );
}
console.log(
  'PASS installed xl3-wasm@0.2.1: auto matches JS; explicit WASM rejects incompatible contract; five empty-output fixtures agree',
);
