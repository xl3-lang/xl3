import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { convertJson } from '@xl3-lang/xl3';

const template = await readFile('template.xlsx');
const customers = JSON.parse(await readFile('customers.json', 'utf8'));

const source = {
  version: 'xl3-source-json/0.1',
  sources: {
    default: {
      headers: ['Account', 'Region', 'Renewal', 'Owner'],
      rows: customers.map((customer) => [
        customer.account,
        customer.region,
        customer.renewal,
        customer.owner,
      ]),
    },
  },
};

const files = await convertJson(template, source, { engine: 'js' });
await mkdir('output', { recursive: true });
for (const file of files) {
  const path = join('output', file.filename);
  await writeFile(path, file.data);
  console.log(`Wrote ${path}`);
}
