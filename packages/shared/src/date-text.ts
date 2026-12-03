import { toAsciiDigits } from './digits';

/** "2026-12-03" → "03/12/2026" (day/month/year, the shop's format); '' for an empty or malformed value. */
export function isoToDayMonthYear(iso: string | null | undefined): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso ?? '');
  return m ? `${m[3]}/${m[2]}/${m[1]}` : '';
}

/**
 * Reads a date typed as day/month/year → ISO "yyyy-mm-dd", or null when it is not a real calendar date.
 * Accepts `/`, `-`, `.` or spaces between the parts, Arabic-Indic digits, 1–2 digit day and month,
 * a 2-digit year (→ 20yy), and 8 digits with no separator (ddmmyyyy, as typed on a number pad).
 */
export function parseDayMonthYear(text: string): string | null {
  const s = toAsciiDigits(text).trim();
  let parts: string[] | null = null;
  if (/^\d{8}$/.test(s)) parts = [s.slice(0, 2), s.slice(2, 4), s.slice(4)];
  else {
    const m = /^(\d{1,2})\s*[/.\-\s]\s*(\d{1,2})\s*[/.\-\s]\s*(\d{2}|\d{4})$/.exec(s);
    if (m) parts = [m[1]!, m[2]!, m[3]!];
  }
  if (!parts) return null;
  const day = Number(parts[0]);
  const month = Number(parts[1]);
  const year = parts[2]!.length === 2 ? 2000 + Number(parts[2]) : Number(parts[2]);
  if (year < 1900 || year > 2200 || month < 1 || month > 12 || day < 1) return null;
  const days = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (day > days) return null;
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}
