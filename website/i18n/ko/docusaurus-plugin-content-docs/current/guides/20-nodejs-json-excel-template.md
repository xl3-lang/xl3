---
title: 'Node.js에서 JSON 데이터를 기존 Excel 양식에 채우기'
description: 'Node.js에서 JSON 배열을 기존 Excel 템플릿에 채우는 실행 예제입니다. XLSX 양식, 고객 데이터, 전체 코드와 완성 파일을 내려받아 따라 해보세요.'
sidebar_label: '20 · JSON으로 Excel 양식 채우기'
pagination_label: '20 · JSON으로 Excel 양식 채우기'
---

# Node.js에서 JSON 데이터를 기존 Excel 양식에 채우기

Node.js에서 기존 Excel 양식에 JSON을 넣으려면 `.xlsx` 파일을 읽고, 데이터를 열 이름에 연결한 뒤 `convertJson`을 호출합니다. xl3는 템플릿의 레이아웃을 사용해 Excel 파일을 만듭니다.

고객 다섯 명의 갱신 금액과 **Tier**를 담은 보고서를 만들어 봅니다. 제목, 글꼴, 열 너비, 숫자 서식은 Excel 양식에서 관리합니다. 데이터는 JSON으로 전달하므로 원본 데이터용 Excel 파일은 필요 없습니다.

## 1. 예제를 내려받아 실행하기

[전체 예제 ZIP 내려받기](pathname:///downloads/nodejs-json-excel-template/example.zip)를 눌러 새 폴더에 압축을 풉니다. 필요한 파일만 따로 받을 수도 있습니다.

| 파일 | 입력·출력 | 역할 |
|---|---|---|
| [template.xlsx](pathname:///downloads/nodejs-json-excel-template/template.xlsx) | 입력 | 보고서 레이아웃과 템플릿 표현식 |
| [customers.json](pathname:///downloads/nodejs-json-excel-template/customers.json) | 입력 | 일반 JSON 객체로 작성한 고객 다섯 명의 데이터 |
| [generate.mjs](pathname:///downloads/nodejs-json-excel-template/generate.mjs) | 실행 코드 | 레코드를 열에 연결하고 Excel 파일 생성 |
| [customer-renewal-report.xlsx](pathname:///downloads/nodejs-json-excel-template/customer-renewal-report.xlsx) | 결과 예시 | 직접 생성한 파일과 비교할 완성 보고서 |

Node.js 22 이상을 권장합니다. 터미널에서 **압축을 푼 폴더**, 즉 `generate.mjs`와 `template.xlsx`가 있는 폴더로 이동한 뒤 실행합니다.

```bash
npm init -y
npm install @xl3-lang/xl3@1.0.0-rc.3
node generate.mjs
```

이 예제는 릴리스 후보 버전인 `1.0.0-rc.3`을 지정해 설치합니다. 파일 확장자가 `.mjs`이므로 `package.json`의 `type` 항목을 바꾸지 않아도 ES module의 `import` 문법을 사용할 수 있습니다.

실행이 끝나면 다음 메시지가 나옵니다.

```text
Wrote output/customer-renewal-report.xlsx
```

`output` 폴더의 파일을 Excel에서 열고 내려받은 완성 보고서와 비교합니다.

## 2. JSON과 Excel 양식 연결하기

`customers.json`은 일반 객체 배열입니다.

```json
[
  { "account": "Acme Logistics", "region": "Seoul", "renewal": 18400, "owner": "Mina" },
  { "account": "Beta Works", "region": "Busan", "renewal": 7200, "owner": "Joon" },
  { "account": "Core Labs", "region": "Daejeon", "renewal": 12600, "owner": "Hana" },
  { "account": "Delta Retail", "region": "Incheon", "renewal": 9800, "owner": "Sol" },
  { "account": "Evergreen Foods", "region": "Gwangju", "renewal": 21300, "owner": "Mina" }
]
```

소문자인 JSON 속성을 템플릿의 `Account`, `Region`, `Renewal`, `Owner` 열에 연결합니다. 객체의 속성 순서가 아닌 코드의 배열 순서가 열 위치를 결정합니다.

`template.xlsx`에서 **Renewal Report** 시트를 열어 보세요. 6행에는 열 제목이 있고, 7행에는 고객마다 한 번씩 반복할 템플릿 행이 있습니다.

| 템플릿 셀 | 내용 | 결과 |
|---|---|---|
| A7 | `{{ [Account] }}` | 현재 고객의 회사 이름 |
| E7 | `{{ IF([Renewal] > 10000, "Priority", "Standard") }}` | 10,000 초과이면 Priority, 그 외에는 Standard |
| B3 | `{{ COUNT() }}` | 고객 수 5 |

B7, C7, D7도 `Region`, `Renewal`, `Owner`를 읽습니다. 중괄호를 포함한 표현식을 셀에 텍스트로 입력하세요. 갱신 금액의 천 단위 구분 기호는 JSON 문자열 대신 Excel 숫자 서식으로 설정합니다.

`__config__` 시트의 `output_file_pattern` 값은 `customer-renewal-report.xlsx`입니다. 결과 파일명을 바꾸려면 이 값을 수정합니다. 같은 시트의 `source_sheet`, `source_table`은 XLSX 데이터를 읽을 때 쓰는 설정이며, JSON 변환에서는 코드로 전달한 열 이름과 행을 사용합니다.

## 3. Node.js 전체 코드

다운로드에 포함된 `generate.mjs`의 전체 내용입니다.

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

`convertJson`의 첫 번째 인수는 읽어 온 Excel 템플릿입니다. 두 번째 인수는 `xl3-source-json/0.1` 형식의 데이터이며, 이 양식은 `sources.default`의 행을 사용합니다. `headers`는 열 이름이고, `rows`의 각 배열은 그 순서에 맞춘 한 고객의 값입니다.

일반 객체 배열을 열 이름과 행 배열로 변환하는 과정입니다. 여기서는 `renewal` 속성을 `Renewal` 열로 연결합니다.

API는 출력 파일 배열을 반환합니다. 이 템플릿은 파일 하나를 생성하며, 마지막 반복문은 각 파일의 `data`를 반환된 `filename`으로 `./output`에 저장합니다.

## 4. 결과 확인하기

출력 파일의 7–11행에는 다음 값이 들어갑니다.

| Account | Region | Renewal | Owner | Tier |
|---|---|---:|---|---|
| Acme Logistics | Seoul | 18,400 | Mina | Priority |
| Beta Works | Busan | 7,200 | Joon | Standard |
| Core Labs | Daejeon | 12,600 | Hana | Priority |
| Delta Retail | Incheon | 9,800 | Sol | Standard |
| Evergreen Foods | Gwangju | 21,300 | Mina | Priority |

상단 Accounts 값은 **5**, Tier는 **Priority 3개, Standard 2개**입니다. 갱신 금액을 10,000 기준 위아래로 바꾸고 다시 실행하면 Tier가 달라집니다. 비교 연산자가 `>`이므로 정확히 10,000이면 Standard입니다.

Tier 규칙은 템플릿 E7의 표현식에서 수정합니다. 계속 사용할 레이아웃 변경도 출력 파일이 아닌 `template.xlsx`에 저장하세요.

## 5. DB 조회 결과와 실제 업무 양식에 적용하기

DB에서 객체 배열을 얻고 있다면 JSON 파일을 읽는 부분을 조회 결과로 바꿉니다. 필드가 `account`, `region`, `renewal`, `owner`라면 이후 코드는 그대로 사용합니다. 다른 이름이라면 `customers.map`의 속성 접근 부분을 수정합니다.

다른 양식에는 한 상세 행에 마커와 서식을 지정합니다. `headers`는 `[Column]`의 이름과 대소문자까지 맞추고, 행 배열에는 열 순서대로 값 네 개를 넣습니다. 열을 추가할 때는 `headers`, 행 매핑, 템플릿 마커를 함께 수정합니다.

xl3는 `{{ ... }}` 안의 지원하는 표현식을 계산합니다. 완전한 Excel 계산기는 아니며 일반 Excel 수식을 다시 계산하지 않습니다. 차트 보존도 보장하지 않습니다. 복잡한 기존 양식에 적용하기 전에는 [지원 범위](/ko/support-matrix)를 확인하고 실제 결과 파일을 점검하세요. 추가 계산 규칙은 [조건부 셀 가이드](/ko/guides/conditional-cells)에서 이어서 볼 수 있습니다.
