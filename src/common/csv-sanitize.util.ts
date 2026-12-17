/**
 * Sanitizes a string cell for CSV export to prevent CSV / Formula Injection (CWE-1236).
 * If a cell value starts with =, +, -, @, \t, or \r, spreadsheet applications (Excel, LibreOffice,
 * Google Sheets) treat it as a formula or dynamic data exchange (DDE) command.
 * Prepending a single quote (') forces spreadsheet software to treat the content as literal text.
 */
export function sanitizeCsvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  const str = String(value);
  if (/^[=+\-@\t\r]/.test(str)) {
    return `'${str}`;
  }
  return str;
}

/**
 * Escapes and quotes a cell value safely for CSV export.
 */
export function escapeCsvCell(value: unknown): string {
  const sanitized = sanitizeCsvCell(value);
  return `"${sanitized.replace(/"/g, '""')}"`;
}
