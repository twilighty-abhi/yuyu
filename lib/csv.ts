/**
 * Formula sigils remain active after leading whitespace/control characters in
 * common spreadsheet importers.
 */
const LEADING_FORMULA = /^[\p{White_Space}\p{Cc}\p{Cf}]*[=+\-@]/u;
/**
 * Readers that split on `;` (Excel with a European list separator) or TAB
 * (paste, "Text to columns", LibreOffice's guess) start a new cell after those
 * characters, so a sigil there starts a formula too.
 */
const FORMULA_AFTER_SEPARATOR = /([;\t][\p{White_Space}\p{Cc}\p{Cf}]*)([=+\-@])/gu;

/** Encode an untrusted value as a CSV cell safe to open in a spreadsheet. */
export function escapeCsvCell(value: string): string {
  // An apostrophe forces a literal value wherever a cell could begin.
  const leadingSafe = LEADING_FORMULA.test(value) ? `'${value}` : value;
  const safeValue = leadingSafe.replace(FORMULA_AFTER_SEPARATOR, "$1'$2");
  // Quote `;` and TAB as well as the RFC 4180 characters, so readers that
  // split on them keep the cell whole.
  return /[",\n\r;\t]/.test(safeValue)
    ? `"${safeValue.replace(/"/g, '""')}"`
    : safeValue;
}

export function buildCsv(rows: ReadonlyArray<ReadonlyArray<string>>) {
  return rows.map((row) => row.map(escapeCsvCell).join(",")).join("\n");
}
