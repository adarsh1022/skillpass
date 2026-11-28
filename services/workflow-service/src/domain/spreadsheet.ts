import { parse as parseCsv } from 'csv-parse/sync';
import { readSheet } from 'read-excel-file/node';

/**
 * Candidate upload (assignment F1, moment M1): centres send the spreadsheet they already keep,
 * as CSV or XLSX. EVERY row is validated and ALL problems are reported with their spreadsheet
 * line numbers; the caller saves nothing unless the whole file is valid.
 */

export const MAX_ROWS = 5_000;
export const CSV_TYPES = ['text/csv', 'application/csv', 'text/plain'];
export const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

export interface CandidateRow {
  line: number;
  enrollmentNo: string;
  fullName: string;
  phone: string;
  attendancePct: number;
  assessmentScore: number;
  practicalPassed: boolean;
  dateOfBirth: string | null;
}

export interface RowError {
  /** 1-based line in the spreadsheet (the header is line 1). 0 = whole file. */
  line: number;
  column?: string;
  value?: string;
  message: string;
}

export type ParseResult = { ok: true; candidates: CandidateRow[] } | { ok: false; errors: RowError[] };

type Field = 'enrollmentNo' | 'fullName' | 'phone' | 'attendancePct' | 'assessmentScore' | 'practicalPassed' | 'dateOfBirth';

/** Accepted header spellings (case, spaces and punctuation ignored). */
const HEADER_ALIASES: Record<Field, string[]> = {
  enrollmentNo: ['enrollmentno', 'enrolmentno', 'enrollment', 'enrolment', 'enrollmentnumber', 'rollno', 'id'],
  fullName: ['fullname', 'name', 'candidatename', 'candidate'],
  phone: ['phone', 'mobile', 'phonenumber', 'mobilenumber', 'whatsapp'],
  attendancePct: ['attendancepct', 'attendance', 'attendancepercent', 'attendancepercentage'],
  assessmentScore: ['assessmentscore', 'marks', 'score', 'assessment', 'marksobtained'],
  practicalPassed: ['practicalpassed', 'practical', 'practicalpass', 'practicalresult'],
  dateOfBirth: ['dateofbirth', 'dob', 'birthdate'],
};
const REQUIRED: Field[] = ['enrollmentNo', 'fullName', 'phone', 'attendancePct', 'assessmentScore', 'practicalPassed'];
const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

function cellToString(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  return String(v).trim();
}

/** Bytes -> table of strings. Throws on an unreadable file (reported as a file-level error). */
export async function readTable(body: Buffer, contentType: string): Promise<string[][]> {
  if (contentType.startsWith(XLSX_TYPE)) {
    const rows = await readSheet(body);
    return rows.map((r) => r.map(cellToString));
  }
  const text = body.toString('utf8').replace(/^﻿/, ''); // Excel adds a BOM to CSV exports
  return parseCsv(text, { relax_column_count: true, skip_empty_lines: false, trim: true }) as string[][];
}

const PHONE_E164 = /^\+[1-9]\d{7,14}$/;
/** Indian 10-digit mobiles are normalised to +91 (assumption: the programme is in India). */
function normalisePhone(raw: string): string | null {
  const compact = raw.replace(/[\s()-]/g, '');
  if (PHONE_E164.test(compact)) return compact;
  if (/^[6-9]\d{9}$/.test(compact)) return `+91${compact}`;
  if (/^0[6-9]\d{9}$/.test(compact)) return `+91${compact.slice(1)}`;
  return null;
}

function parsePercent(raw: string): number | null {
  if (!/^\d{1,3}(\.\d{1,2})?%?$/.test(raw)) return null;
  const n = Number(raw.replace('%', ''));
  return n >= 0 && n <= 100 ? n : null;
}

function parseBool(raw: string): boolean | null {
  const v = raw.toLowerCase();
  if (['yes', 'y', 'true', '1', 'pass', 'passed', 'p'].includes(v)) return true;
  if (['no', 'n', 'false', '0', 'fail', 'failed', 'f'].includes(v)) return false;
  return null;
}

function parseDate(raw: string): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw) ?? null;
  const d = m ? new Date(`${raw}T00:00:00Z`) : null;
  if (!d || Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== raw) return null;
  return raw;
}

export function validateTable(table: string[][]): ParseResult {
  const nonEmpty = table.findIndex((r) => r.some((c) => c !== ''));
  if (nonEmpty === -1) return { ok: false, errors: [{ line: 0, message: 'The spreadsheet is empty' }] };

  const header = table[nonEmpty]!;
  const headerLine = nonEmpty + 1;
  const columns = new Map<Field, number>();
  header.forEach((h, i) => {
    const key = norm(h);
    for (const [field, aliases] of Object.entries(HEADER_ALIASES) as Array<[Field, string[]]>) {
      if (aliases.includes(key) && !columns.has(field)) columns.set(field, i);
    }
  });
  const missing = REQUIRED.filter((f) => !columns.has(f));
  if (missing.length > 0) {
    return {
      ok: false,
      errors: [{ line: headerLine, message: `Missing required column(s): ${missing.join(', ')}. Found: ${header.join(', ')}` }],
    };
  }

  const errors: RowError[] = [];
  const candidates: CandidateRow[] = [];
  const seen = new Map<string, number>();
  const dataRows = table.slice(nonEmpty + 1);
  if (dataRows.filter((r) => r.some((c) => c !== '')).length > MAX_ROWS) {
    return { ok: false, errors: [{ line: 0, message: `Too many rows (max ${MAX_ROWS})` }] };
  }

  dataRows.forEach((row, idx) => {
    const line = headerLine + idx + 1;
    if (!row.some((c) => c !== '')) return; // blank line
    const get = (f: Field) => (columns.has(f) ? (row[columns.get(f)!] ?? '') : '');
    const bad = (column: Field, value: string, message: string) => errors.push({ line, column, value, message });
    let rowOk = true;
    const fail = (column: Field, value: string, message: string) => {
      rowOk = false;
      bad(column, value, message);
    };

    const enrollmentNo = get('enrollmentNo');
    if (!/^[A-Za-z0-9][A-Za-z0-9/_.-]{0,39}$/.test(enrollmentNo)) fail('enrollmentNo', enrollmentNo, 'Enrollment number is required (letters, digits, - / _ .; max 40)');
    else if (seen.has(enrollmentNo.toUpperCase())) fail('enrollmentNo', enrollmentNo, `Duplicate enrollment number (also on line ${seen.get(enrollmentNo.toUpperCase())})`);
    else seen.set(enrollmentNo.toUpperCase(), line);

    const fullName = get('fullName').replace(/\s+/g, ' ');
    if (fullName.length < 2 || fullName.length > 120 || /[<>{}]/.test(fullName)) fail('fullName', fullName, 'Full name is required (2-120 characters)');

    const phoneRaw = get('phone');
    const phone = normalisePhone(phoneRaw);
    if (!phone) fail('phone', phoneRaw, 'Phone must be a 10-digit mobile or E.164 (+919876543210)');

    const attRaw = get('attendancePct');
    const attendancePct = parsePercent(attRaw);
    if (attendancePct === null) fail('attendancePct', attRaw, 'Attendance must be a number from 0 to 100');

    const scoreRaw = get('assessmentScore');
    const assessmentScore = parsePercent(scoreRaw);
    if (assessmentScore === null) fail('assessmentScore', scoreRaw, 'Marks must be a number from 0 to 100');

    const pracRaw = get('practicalPassed');
    const practicalPassed = parseBool(pracRaw);
    if (practicalPassed === null) fail('practicalPassed', pracRaw, 'Practical must be yes/no (or pass/fail, true/false, 1/0)');

    const dobRaw = get('dateOfBirth');
    const dateOfBirth = dobRaw === '' ? null : parseDate(dobRaw);
    if (dobRaw !== '' && dateOfBirth === null) fail('dateOfBirth', dobRaw, 'Date of birth must be YYYY-MM-DD');

    if (rowOk) {
      candidates.push({
        line,
        enrollmentNo,
        fullName,
        phone: phone!,
        attendancePct: attendancePct!,
        assessmentScore: assessmentScore!,
        practicalPassed: practicalPassed!,
        dateOfBirth,
      });
    }
  });

  if (errors.length > 0) return { ok: false, errors };
  if (candidates.length === 0) return { ok: false, errors: [{ line: 0, message: 'No candidate rows found' }] };
  return { ok: true, candidates };
}

export async function parseCandidateSpreadsheet(body: Buffer, contentType: string): Promise<ParseResult> {
  let table: string[][];
  try {
    table = await readTable(body, contentType);
  } catch (err) {
    return { ok: false, errors: [{ line: 0, message: `Could not read the file as ${contentType.startsWith(XLSX_TYPE) ? 'XLSX' : 'CSV'}: ${(err as Error).message}` }] };
  }
  return validateTable(table);
}
