import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { evaluateCandidate, explain, ruleSetRulesSchema } from '../src/domain/eligibility';
import { parseCandidateSpreadsheet, validateTable } from '../src/domain/spreadsheet';

const rules = { minAttendancePct: 75, minAssessmentScore: 40, requirePracticalPass: true };

describe('evaluateCandidate (rules in data, inclusive boundaries)', () => {
  const cases: Array<[string, { attendancePct: number; assessmentScore: number; practicalPassed: boolean }, boolean]> = [
    ['exactly at both minimums', { attendancePct: 75, assessmentScore: 40, practicalPassed: true }, true],
    ['attendance just below', { attendancePct: 74.99, assessmentScore: 90, practicalPassed: true }, false],
    ['marks just below', { attendancePct: 100, assessmentScore: 39.99, practicalPassed: true }, false],
    ['practical failed when required', { attendancePct: 100, assessmentScore: 100, practicalPassed: false }, false],
  ];
  it.each(cases)('%s', (_n, facts, eligible) => {
    expect(evaluateCandidate(rules, facts).eligible).toBe(eligible);
  });

  it('practical is ignored when the course does not require it', () => {
    const e = evaluateCandidate({ ...rules, requirePracticalPass: false }, { attendancePct: 80, assessmentScore: 50, practicalPassed: false });
    expect(e.eligible).toBe(true);
    expect(e.results.map((r) => r.rule)).toEqual(['MIN_ATTENDANCE', 'MIN_ASSESSMENT_SCORE']);
  });

  it('explains every failed rule ("see who qualifies and why")', () => {
    const e = evaluateCandidate(rules, { attendancePct: 60, assessmentScore: 30, practicalPassed: false });
    expect(explain(e)).toBe('Attendance 60 below required 75; Assessment score 30 below required 40; Practical not passed');
  });

  it('rule schema rejects unknown keys and out-of-range values', () => {
    expect(() => ruleSetRulesSchema.parse({ ...rules, minAttendancePct: 101 })).toThrow();
    expect(() => ruleSetRulesSchema.parse({ ...rules, bonus: 1 })).toThrow();
  });
});

describe('spreadsheet validation (moment M1: exact errors, all-or-nothing)', () => {
  const demo = (f: string) => readFileSync(join(__dirname, '..', '..', '..', 'demo', f));

  it('accepts the demo CSV with flexible headers, normalising phones to E.164', async () => {
    const r = await parseCandidateSpreadsheet(demo('batch-elec-valid.csv'), 'text/csv');
    if (!r.ok) throw new Error(JSON.stringify(r.errors));
    expect(r.candidates).toHaveLength(6);
    expect(r.candidates[0]).toMatchObject({ line: 2, enrollmentNo: 'E-0001', phone: '+919876543210', practicalPassed: true, dateOfBirth: '2004-03-15' });
  });

  it('reports EVERY bad row with line and column, and returns no candidates', async () => {
    const r = await parseCandidateSpreadsheet(demo('batch-elec-with-errors.csv'), 'text/csv');
    expect(r.ok).toBe(false);
    if (r.ok) return;
    const brief = r.errors.map((e) => `${e.line}:${e.column}`);
    expect(brief).toEqual(['3:phone', '4:attendancePct', '5:enrollmentNo', '6:practicalPassed', '6:dateOfBirth']);
    expect(r.errors.find((e) => e.column === 'enrollmentNo')!.message).toContain('also on line 2');
  });

  it('missing required columns is a single file-level error naming them', () => {
    const r = validateTable([['Name', 'Phone'], ['A', '9876543210']]);
    expect(r).toMatchObject({ ok: false, errors: [{ line: 1 }] });
    if (!r.ok) expect(r.errors[0]!.message).toMatch(/enrollmentNo.*attendancePct.*assessmentScore.*practicalPassed/);
  });

  it('empty file and header-only file are rejected', () => {
    expect(validateTable([])).toMatchObject({ ok: false });
    expect(validateTable([['Enrollment No', 'Name', 'Phone', 'Attendance', 'Marks', 'Practical']])).toMatchObject({
      ok: false,
      errors: [{ message: 'No candidate rows found' }],
    });
  });

  it('handles a UTF-8 BOM, blank lines and percent signs', async () => {
    const csv = '﻿Enrollment No,Name,Phone,Attendance,Marks,Practical\n\nA1,Ravi Kumar,09876543210,80%,45,pass\n';
    const r = await parseCandidateSpreadsheet(Buffer.from(csv), 'text/csv');
    expect(r).toMatchObject({ ok: true, candidates: [{ line: 3, phone: '+919876543210', attendancePct: 80, practicalPassed: true }] });
  });

  it('an unreadable XLSX is a file-level error, not a crash', async () => {
    const r = await parseCandidateSpreadsheet(Buffer.from('not a zip'), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    expect(r).toMatchObject({ ok: false, errors: [{ line: 0 }] });
  });
});
