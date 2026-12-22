import assert from "node:assert/strict";
import test from "node:test";
import { parseAsakashiHtml } from "../src/lib/asakashi-parser.ts";

const sample = `
<table class="search-result-table">
  <tr class="model-title"><td colspan="9"><h3>TOYOTA &nbsp;&raquo;&nbsp; Prius</h3></td></tr>
  <tr>
    <td data-title="YEAR">08.03~12.11</td>
    <td data-title="ENG VOL">1500</td>
    <td data-title="ENG NO">1NZ-FXE</td>
    <td data-title="BODY NO">NHW20</td>
    <td data-title="OIL"><a href="https://www.jsfilter.jp/catalogue/filter/28761/C110J">C110J</a></td>
    <td data-title="AIR"><a href="https://www.jsfilter.jp/catalogue/filter/29429/A1010">A1010</a></td>
    <td data-title="FUEL"><a href="/catalogue/filter/121080/FS8009">FS8009</a></td>
    <td data-title="CABIN"><a href="https://www.jsfilter.jp/catalogue/filter/29038/AC102J">AC102J</a></td>
    <td data-title="TRANS"></td>
  </tr>
</table>`;

test("извлекает двигатель, кузов и масляный фильтр Asakashi", () => {
  const applications = parseAsakashiHtml(sample);
  assert.equal(applications.length, 1);
  assert.equal(applications[0]?.make, "TOYOTA");
  assert.equal(applications[0]?.model, "Prius");
  assert.equal(applications[0]?.engineCode, "1NZ-FXE");
  assert.equal(applications[0]?.bodyCode, "NHW20");
  assert.equal(applications[0]?.engineVolumeCc, 1500);
  assert.deepEqual(applications[0]?.filters.oil.map((part) => part.partNumber), ["C110J"]);
  assert.equal(applications[0]?.filters.transmission.length, 0);
});

test("дополняет относительные ссылки фильтров", () => {
  const [application] = parseAsakashiHtml(sample);
  assert.equal(application?.filters.fuel[0]?.url, "https://www.jsfilter.jp/catalogue/filter/121080/FS8009");
});
