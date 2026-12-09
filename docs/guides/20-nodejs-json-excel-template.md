# Fill an Excel template with JSON in Node.js

To fill an existing Excel template with JSON in Node.js, load your `.xlsx`, map your application records to named columns, and call `convertJson`. xl3 writes the result as an Excel workbook using the template's layout.

Build a report with five customers and a calculated **Tier** column. Headings, fonts, widths, and number formats live in the workbook. Data stays in JSON; no source Excel file is needed.

## 1. Download and run the example

[Download the complete example ZIP](../../website/static/downloads/nodejs-json-excel-template/example.zip) and extract it into a new folder. The files are also available individually:

| File | Input or output | Purpose |
|---|---|---|
| [template.xlsx](../../website/static/downloads/nodejs-json-excel-template/template.xlsx) | Input | Report layout and template expressions |
| [customers.json](../../website/static/downloads/nodejs-json-excel-template/customers.json) | Input | Five customer records as ordinary JSON objects |
| [generate.mjs](../../website/static/downloads/nodejs-json-excel-template/generate.mjs) | Script | Maps the records and generates the workbook |
| [customer-renewal-report.xlsx](../../website/static/downloads/nodejs-json-excel-template/customer-renewal-report.xlsx) | Reference output | Completed report to compare with your result |

Node.js 22 or later is recommended. Open a terminal **in the extracted folder**, where `generate.mjs` and `template.xlsx` are located, and run:

```bash
npm init -y
npm install @xl3-lang/xl3@1.0.0-rc.3
node generate.mjs
```

This example pins release candidate `1.0.0-rc.3`. The `.mjs` extension enables ES module imports without changing the `type` field in `package.json`.

The command prints:

```text
Wrote output/customer-renewal-report.xlsx
```

Open that file in Excel and compare it with the downloaded reference workbook.

## 2. Understand the JSON and template

`customers.json` contains an ordinary object array:

```json
[
  { "account": "Acme Logistics", "region": "Seoul", "renewal": 18400, "owner": "Mina" },
  { "account": "Beta Works", "region": "Busan", "renewal": 7200, "owner": "Joon" },
  { "account": "Core Labs", "region": "Daejeon", "renewal": 12600, "owner": "Hana" },
  { "account": "Delta Retail", "region": "Incheon", "renewal": 9800, "owner": "Sol" },
  { "account": "Evergreen Foods", "region": "Gwangju", "renewal": 21300, "owner": "Mina" }
]
```

The JSON property names are lowercase. The script maps them to the template's `Account`, `Region`, `Renewal`, and `Owner` columns; it does not depend on object property order.

Open `template.xlsx` and select **Renewal Report**. Row 6 holds the column headings. Row 7 is the template row that expands once for each customer.

| Template cell | Contents | Result |
|---|---|---|
| A7 | `{{ [Account] }}` | Account name from the current customer |
| E7 | `{{ IF([Renewal] > 10000, "Priority", "Standard") }}` | Priority above 10,000; Standard otherwise |
| B3 | `{{ COUNT() }}` | Number of customers: 5 |

B7, C7, and D7 read `Region`, `Renewal`, and `Owner` in the same way. Keep the markers as cell text, including the braces. Format the template cells in Excel to control the report's appearance.

The `__config__` sheet sets `output_file_pattern` to `customer-renewal-report.xlsx`. Its `source_sheet` and `source_table` settings are for XLSX data input; JSON conversion uses the supplied headers and rows instead.

## 3. The complete Node.js code

This is the full `generate.mjs` included in the download:

```js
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
```

`convertJson` takes the template bytes and the `xl3-source-json/0.1` data structure. `sources.default` is the data used by this template. The `headers` array names the columns, and each `rows` entry provides values in exactly that order.

The API returns an array of output files. This template produces one workbook; the loop writes its `data` bytes under the returned `filename` in `./output`.

## 4. Check the result

The output contains these records in rows 7–11:

| Account | Region | Renewal | Owner | Tier |
|---|---|---:|---|---|
| Acme Logistics | Seoul | 18,400 | Mina | Priority |
| Beta Works | Busan | 7,200 | Joon | Standard |
| Core Labs | Daejeon | 12,600 | Hana | Priority |
| Delta Retail | Incheon | 9,800 | Sol | Standard |
| Evergreen Foods | Gwangju | 21,300 | Mina | Priority |

The Accounts count is **5**, with **3 Priority** and **2 Standard** customers. Change a renewal amount across the 10,000 threshold and rerun the script to see its Tier change. A value of exactly 10,000 remains Standard because the expression uses `>`.

## 5. Use your own data and workbook

For database results, replace the JSON file read with your query's array of objects. Keep the same mapping if the returned fields are `account`, `region`, `renewal`, and `owner`. Otherwise, change the property accessors inside `customers.map`.

When adapting another workbook, put the matching markers in one detail row and style that row. Header names must match the names inside `[Column]`, including capitalization. Each mapped row must supply four values in header order. Pass renewal amounts as numbers; use the Excel cell's number format for display separators.

xl3 evaluates supported expressions inside `{{ ... }}`; it is not a complete Excel formula engine and does not recalculate ordinary Excel formulas. Chart preservation is not guaranteed. Check the [support matrix](../support-matrix.md) before adapting a workbook with more complex features. For additional render-time rules, continue with [conditional cells](./02-conditional-cells.md).
