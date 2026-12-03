import { TextEncoder } from "util";
import { extractTable } from "./extract";
import { analyzeManualPaste, MANUAL_PASTE_COLUMNS, MANUAL_PASTE_PROFILE } from "./manualPaste";
import { priceState, projectRows } from "./model";
import { analyzeImportDates, importRowDates } from "./tableDates";

beforeAll(() => { global.TextEncoder = TextEncoder; });
const article = (code = "02.640.002.00109", info = "PROMO") => [code,
  "BOSCH - Máq. Secar Roupa Serie8 WRB247D0ES", "WRB247D0ES", "4242005528479",
  "1\u00a0172,99", "1\u00a0277,99", "1\u00a0348,99", "A", "0", "0", "0", "0", "1", "02/dez.", "-", "-", "SIM", info];
const tsv = rows => rows.map(row => row.join("\t")).join("\r\n");
const markdown = rows => rows.map((row, i) => `| ${row.join(" | ")} |${i === 0 ? `\n| ${row.map(() => ":-:").join(" | ")} |` : ""}`).join("\n");
const parse = text => analyzeManualPaste(extractTable({ text, profile: MANUAL_PASTE_PROFILE }));
const project = text => { const result = parse(text);return { ...result, rows: projectRows(result.sheet, result.mapping) }; };

test.each([tsv, markdown])("headerless paste retains the first article and the exact fixed prices (%#)", encode => {
  const result = project(encode([article(), article("02.640.002.00145")]));
  expect(result.mapping.headerRow).toBe(-1);expect(result.rows).toHaveLength(2);
  expect(result.rows[0]).toMatchObject({ code: "02.640.002.00109", originalCents: 117299, cents: 127799,
    extra: { ean: "4242005528479", warehouses: { ae: 0, aea: 0, aev: 0, a10: 0, a1e: 1 } } });
  expect(priceState(result.rows[0].originalCents, result.rows[0].cents)).toBe("Aumento");
  expect(result.rows[0].cents).not.toBe(134899);
});
test("the named header is optional, validated, and not treated as an article", () => {
  const result = project(tsv([MANUAL_PASTE_COLUMNS, article()]));
  expect(result.mapping.headerRow).toBe(0);expect(result.rows).toHaveLength(1);
  const legacy = [...MANUAL_PASTE_COLUMNS];legacy[0] = "CODIGO";legacy[2] = "PN";legacy[6] = "PV3";legacy[16] = "ALTERADO PRIMAVERA";
  expect(project(tsv([legacy, article()])).rows[0].originalCents).toBe(117299);
  const swapped = [...MANUAL_PASTE_COLUMNS];[swapped[4], swapped[6]] = [swapped[6], swapped[4]];
  expect(() => parse(tsv([swapped, article()]))).toThrow("ordem das colunas");
});
test("the provided 18 replacement entries remain excluded, including the first and last", () => {
  const codes = ["00109", "00110", "00103", "00088", "00106", "00102", "00172", "00111", "00107", "00108", "00097", "00135", "00136", "00173", "00170", "00091", "00025", "00145"];
  const result = project(markdown(codes.map(code => article(`02.640.002.${code}`, "REPOSIÇÃO PVPS"))));
  expect(result.rows).toHaveLength(18);expect(result.rows.every(row => row.classification === "excluded")).toBe(true);
  expect(result.rows.map(row => row.code)).toEqual(codes.map(code => `02.640.002.${code}`));
});
test("dates in columns 15/16 are preserved independently; the update date never starts a campaign", () => {
  const one = article(), two = article("02.640.002.00145");one[14] = "15-12";one[15] = "20-12";two[14] = "15-12";two[15] = "30-12";
  const result = project(tsv([one, two]));
  const analysis = analyzeImportDates([result], 2026);expect(analysis.perItem).toBe(true);
  expect(importRowDates(result.rows[0], {}, 2026)).toMatchObject({ start: "2026-12-15", end: "2026-12-20", error: "" });
  expect(importRowDates(result.rows[1], {}, 2026).end).toBe("2026-12-30");
  const empty = project(tsv([article()]));expect(analyzeImportDates([empty], 2026).start).toBe("");
  expect(importRowDates(empty.rows[0], {}, 2026).error).toBeTruthy();
  expect(importRowDates(empty.rows[0], { start: "2026-12-03", end: "2026-12-18" }, 2026)).toMatchObject({ start: "2026-12-03", end: "2026-12-18", error: "" });
});
test("invalid prices stay pending and never fall back to PVP3 or another column", () => {
  const row = article();row[4] = "";row[5] = "=1+1";
  const result = project(tsv([row]));expect(result.rows[0]).toMatchObject({ originalCents: null, cents: null });
});
test("a comma decimal and narrow no-break thousands are exact; equal prices are not discounts", () => {
  const row = article();row[4] = "1\u202f277,99";row[5] = "1 277,99";
  const result = project(tsv([row]));expect(result.rows[0].originalCents).toBe(127799);
  expect(priceState(result.rows[0].originalCents, result.rows[0].cents)).toBe("Sem alteração");
});
test("HTML copied from an email is parsed as data with the same contract", () => {
  const row = article();row[3] = "0123456789012";
  const html = `<table><tbody><tr>${row.map(cell => `<td>${cell}</td>`).join("")}</tr></tbody></table>`;
  const result = project(html);expect(result.rows).toHaveLength(1);expect(result.rows[0].extra.ean).toBe("0123456789012");
  expect(() => parse(html + html)).toThrow("única tabela");
});
test("incomplete, extra, reordered and unstructured columns are rejected instead of guessed", () => {
  expect(() => parse(tsv([article().slice(0, 17)]))).toThrow("esperadas 18 colunas");
  expect(() => parse(tsv([[...article(), "extra"]]))).toThrow("esperadas 18 colunas");
  const shifted = article();[shifted[3], shifted[4]] = [shifted[4], shifted[3]];
  expect(() => parse(tsv([shifted]))).toThrow("ordem das colunas");
  expect(() => parse("Artigo;Descrição;Preço\n001;Produto;10,00")).toThrow("18 colunas");
  expect(() => parse(tsv([MANUAL_PASTE_COLUMNS]))).toThrow("não contém artigos");
});
test("Markdown pipes within escaped descriptions remain inside one cell", () => {
  const row = article();row[1] = "Produto \\| descrição";
  expect(project(markdown([row])).rows[0].extra.description).toBe("Produto | descrição");
});
test("more than 2000 articles is rejected before campaign preparation", () => {
  expect(() => parse(tsv(Array.from({ length: 2001 }, () => article())))).toThrow("2 000");
});
test("CSV and arbitrary supplier layouts remain available without the manual clipboard profile", () => {
  const sheets = extractTable({ text: "Artigo;PVP2;PVP2PROMO\n001;100,00;80,00" });
  expect(sheets[0].rows[1][2].text).toBe("80,00");
});
