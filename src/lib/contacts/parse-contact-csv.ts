/**
 * CSV parsing for the contacts import modal. Shared + unit-tested so
 * tag-column handling stays aligned with phone/name/email/company.
 */

import { parseInternationalPhone } from '@/lib/whatsapp/phone-utils';

export interface ParsedContactRow {
  phone: string;
  name?: string;
  email?: string;
  company?: string;
  /** Tag names from the optional `tags` column (comma, semicolon or line separated). */
  tagNames: string[];
}

/** Split a CSV cell into unique tag names (case-insensitive de-dupe). */
export function parseTagCell(value: string | undefined): string[] {
  if (!value?.trim()) return [];

  const seen = new Set<string>();
  const names: string[] = [];

  for (const part of value.split(/[,;\r\n]/)) {
    const name = part.trim();
    if (!name) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    names.push(name);
  }

  return names;
}

export interface ParseContactCsvResult {
  rows: ParsedContactRow[];
  /**
   * True when the CSV header includes the required `phone` column.
   * `rows` is empty both when the column is missing and when the file
   * simply has no usable data rows; callers that need to tell those
   * apart (to pick the right error message) read this flag.
   */
  hasPhoneColumn: boolean;
  /** True when the CSV header includes a `tags` column. */
  hasTagsColumn: boolean;
  /** True when the CSV header includes a `company` column. */
  hasCompanyColumn: boolean;
}

export function parseContactCsv(text: string): ParseContactCsvResult {
  // Excel's "CSV UTF-8" starts with a byte-order mark, which would make the
  // first header "\ufeffphone" and hide the phone column.
  const source = text.replace(/^\uFEFF/, '').trim();
  const delimiter = detectDelimiter(source.split(/\r?\n/, 1)[0]);
  const records = parseCsvRecords(source, delimiter);
  if (records.length < 2) {
    return {
      rows: [],
      hasPhoneColumn: false,
      hasTagsColumn: false,
      hasCompanyColumn: false,
    };
  }

  const headers = headerNames(records[0]);

  const phoneIdx = headers.indexOf('phone');
  if (phoneIdx === -1) {
    return {
      rows: [],
      hasPhoneColumn: false,
      hasTagsColumn: false,
      hasCompanyColumn: false,
    };
  }

  const nameIdx = headers.indexOf('name');
  const emailIdx = headers.indexOf('email');
  const companyIdx = headers.indexOf('company');
  const tagsIdx = headers.indexOf('tags');

  const rows: ParsedContactRow[] = [];

  for (const values of records.slice(1)) {
    // A row with no usable phone is pushed through rather than dropped
    // here — dedupeByPhone (shared with the webhook/manual-form paths)
    // already treats an empty normalized key as invalid, and counting
    // it there means the import result can tell the user "N contacts
    // had no phone" instead of the row just vanishing with the total
    // row count silently short of what's actually in the file.
    // Quotes and apostrophes are never part of a number (Excel users type a
    // leading ' to keep it as text). Every other column keeps them.
    // A line break inside the cell would be ignored by the phone check and
    // glue the two parts into a different number, so mark it unusable.
    const phone = phoneCell(values[phoneIdx]).replace(/\s*[\r\n]\s*/g, ' / ');
    const textCell = (idx: number) =>
      values[idx]?.replace(/\s+/g, ' ') || undefined;

    rows.push({
      phone,
      name: textCell(nameIdx),
      email: textCell(emailIdx),
      company: textCell(companyIdx),
      tagNames: tagsIdx >= 0 ? parseTagCell(values[tagsIdx]) : [],
    });
  }

  return {
    rows,
    hasPhoneColumn: true,
    hasTagsColumn: tagsIdx >= 0,
    hasCompanyColumn: companyIdx >= 0,
  };
}

function headerNames(record: string[]): string[] {
  return record.map((h) => h.toLowerCase().replace(/["']/g, ''));
}

function phoneCell(value: string | undefined): string {
  return value?.replace(/["']/g, '').trim() ?? '';
}

/**
 * Excel writes ";" instead of "," where the decimal separator is a comma
 * (pt-BR, es, most of Europe), and some exports use tabs. Pick the one the
 * header line uses most, outside quotes; "," when there is none.
 */
function detectDelimiter(header: string): string {
  const counts: Record<string, number> = { ',': 0, ';': 0, '\t': 0 };
  let inQuotes = false;
  for (const char of header) {
    if (char === '"') inQuotes = !inQuotes;
    else if (!inQuotes && char in counts) counts[char]++;
  }
  let best = ',';
  for (const d of [';', '\t']) if (counts[d] > counts[best]) best = d;
  return best;
}

/**
 * Split CSV text into records of trimmed values, skipping blank lines.
 * A field that starts with a quote may hold delimiters, line breaks and
 * doubled quotes. Any other quote is ordinary text.
 */
function parseCsvRecords(text: string, delimiter: string): string[][] {
  const records: string[][] = [];
  let values: string[] = [];
  let current = '';
  let recordStart = 0;
  // Known once the header record is read. Looked up once: doing it per quoted
  // field takes seconds on a large file.
  let phoneIdx = -1;

  for (let i = 0; i <= text.length; i++) {
    const char = text[i];
    if (char === '"' && !current.trim()) {
      const quoted = readQuotedField(text, i, delimiter);
      if (quoted && !holdsAnotherRecord(text, i, quoted.end, delimiter, phoneIdx)) {
        current = quoted.value;
        i = quoted.end - 1;
        continue;
      }
    }
    if (char === delimiter) {
      values.push(current.trim());
      current = '';
    } else if (char === '\n' || char === undefined) {
      values.push(current.trim());
      if (text.slice(recordStart, i).trim()) {
        records.push(values);
        if (records.length === 1) phoneIdx = headerNames(values).indexOf('phone');
      }
      values = [];
      current = '';
      recordStart = i + 1;
    } else {
      current += char;
    }
  }
  return records;
}

/**
 * True when a later line of the quoted field from `start` to `end` has a
 * phone number in the phone column. Two stray quotes look exactly like one
 * multi-line value, and reading them that way would drop the rows between.
 */
function holdsAnotherRecord(
  text: string,
  start: number,
  end: number,
  delimiter: string,
  phoneIdx: number
): boolean {
  if (phoneIdx === -1) return false;
  const lineEnd = text.indexOf('\n', end);
  const span = text.slice(start, lineEnd === -1 ? text.length : lineEnd);
  return span
    .split('\n')
    .slice(1)
    .some((line) => {
      const cells = parseCsvRecords(line, delimiter)[0];
      return parseInternationalPhone(phoneCell(cells?.[phoneIdx])) !== null;
    });
}

/**
 * Read the quoted field opening at `start`. `end` is the index of the
 * delimiter or line break after it. Text after the closing quote on the same
 * line stays in the field, quotes included. Returns null when the closing
 * quote is missing, or when text follows a value that spans lines, so the
 * caller keeps the opening quote as text.
 */
function readQuotedField(
  text: string,
  start: number,
  delimiter: string
): { value: string; end: number } | null {
  let value = '';
  for (let i = start + 1; i < text.length; i++) {
    if (text[i] !== '"') {
      value += text[i];
    } else if (text[i + 1] === '"') {
      value += '"';
      i++;
    } else {
      let end = i + 1;
      while (end < text.length && text[end] !== delimiter && text[end] !== '\n') {
        end++;
      }
      if (text.slice(i + 1, end).trim()) {
        if (value.includes('\n')) return null;
        return { value: text.slice(start, end), end };
      }
      return { value: value.replace(/\r\n/g, '\n'), end };
    }
  }
  return null;
}
