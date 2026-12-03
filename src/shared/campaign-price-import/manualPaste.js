export const MANUAL_PASTE_PROFILE = "expert-manual-18-v1";
export const MANUAL_PASTE_COLUMNS = Object.freeze([
  "Artigo", "Descrição", "Referência", "EAN", "PVP2 Antes", "PVP2 Atual", "PVP3", "Estado",
  "AE", "AEA", "AEV", "A10", "A1E", "Data de atualização", "Data início", "Data fim", "Alterado", "Informação",
]);
const fold = value => String(value ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]/g, "");
const text = cell => String(cell?.text ?? "").trim();
const empty = value => !value || /^[-–—]$/.test(value);
const HEADERS = [
  ["artigo", "codigo", "codigoartigo", "codigointerno"], ["descricao", "designacao"], ["referencia", "ref", "pn", "modelo"],
  ["ean", "ean13", "codigobarras"], ["pvp2antes", "pvp2anterior", "precoanterior", "antes", "pvp2"],
  ["pvp2atual", "pvp2promo", "pvp2p", "precoatual", "atual"], ["pvp3", "pv3"], ["estado"],
  ["ae"], ["aea"], ["aev"], ["a10"], ["a1e"], ["data", "dataatualizacao", "datadeatualizacao"],
  ["inicio", "datainicio", "datadeinicio"], ["fim", "datafim", "datadefim"], ["alterado", "alteradoprimavera"], ["info", "informacao", "informacoes"],
];

// Only this explicit clipboard contract has positional fields. It is never
// inferred for supplier files or for the Excel campaign's universal importer.
export function analyzeManualPaste(sheets) {
  if (sheets.length !== 1) throw new Error("Cole uma única tabela Expert de 18 colunas.");
  const sheet = sheets[0];
  let headerRow = -1, count = 0, first = true;
  const rows = sheet.rows.map((row, index) => {
    if (row.every(cell => !text(cell))) return row;
    if (row.length !== 18) throw new Error(`Linha ${index + 1}: esperadas 18 colunas, recebidas ${row.length}. Copie a tabela completa, de Artigo a Informação.`);
    if (first && row.every((cell, column) => !cell.unsafe && HEADERS[column].includes(fold(text(cell))))) {
      first = false; headerRow = index; return row;
    }
    first = false;
    const code = text(row[0]), ean = text(row[3]), state = text(row[7]), changed = text(row[16]);
    if (row[0]?.unsafe || !/^\d{2}\.\d{3}\.\d{3}\.\d{5}$/.test(code) || !text(row[1]) ||
        (!empty(ean) && !/^(?:\d{8}|\d{12,14})$/.test(ean)) ||
        (!empty(state) && !/^[a-z]$/i.test(state)) ||
        (!empty(changed) && !["sim", "nao", "s", "n"].includes(fold(changed)))) {
      throw new Error(`Linha ${index + 1}: a ordem das colunas não corresponde à tabela Expert. Use Artigo, Descrição, Referência, EAN, os três preços e as restantes colunas na ordem original.`);
    }
    if (++count > 2000) throw new Error("Cole até 2 000 artigos de cada vez.");
    // A dash means no campaign date. Column 14 is the update date, NEVER the
    // start of a promotion; missing dates use only an explicitly chosen period.
    return row.map((cell, column) => [14, 15].includes(column) && !cell.unsafe && empty(text(cell)) ? { ...cell, text: "" } : cell);
  });
  if (!count) throw new Error("A tabela não contém artigos. Copie também as linhas abaixo dos títulos.");
  return {
    sheet: { ...sheet, rows },
    mapping: { version: 1, headerRow, codeColumn: 0, descriptionColumn: 1, eanColumn: 3,
      originalColumn: 4, priceColumn: 5, startColumn: 14, endColumn: 15, informationColumn: 17,
      warehouseColumns: { ae: 8, aea: 9, aev: 10, a10: 11, a1e: 12 } },
    count,
  };
}

// Markdown's separator is layout, not a header. In the supplied example the
// first Markdown "header" is actually an article and must remain in the data.
export function readManualMarkdown(textValue) {
  const lines = String(textValue).replace(/^\ufeff/, "").split(/\r?\n/).filter(line => line.trim());
  if (!lines.length || !lines.every(line => /^\s*\|.*\|\s*$/.test(line))) return null;
  if (lines.length > 2002) throw new Error("Cole até 2 000 artigos de cada vez.");
  const rows = lines.map(line => {
    const value = line.trim().slice(1, -1), cells = [];
    let cell = "";
    for (let index = 0; index < value.length; index++) {
      if (value[index] === "\\" && ["|", "\\"].includes(value[index + 1])) cell += value[++index];
      else if (value[index] === "|") { cells.push({ text: cell.trim() }); cell = ""; }
      else cell += value[index];
      if (cells.length > 200 || cell.length > 10000) throw new Error("Tabela demasiado extensa. Divida a colagem.");
    }
    cells.push({ text: cell.trim() });
    return cells;
  });
  return rows.filter(row => !row.every(cell => /^:?-+:?$/.test(cell.text)));
}
