import { z } from 'zod';

/**
 * Course qualifying rules live in data (course_rule_sets.rules), versioned and immutable once
 * active (ADR-010). The assignment names exactly these: minimum attendance, minimum marks,
 * sometimes a practical.
 */
export const ruleSetRulesSchema = z
  .object({
    minAttendancePct: z.number().min(0).max(100),
    minAssessmentScore: z.number().min(0).max(100),
    requirePracticalPass: z.boolean(),
    /** Batches with at least this many candidates get a quality-team review (F3). Absent = default. */
    qualityReviewMinCandidates: z.number().int().min(1).max(100_000).optional(),
  })
  .strict();
export type RuleSetRules = z.infer<typeof ruleSetRulesSchema>;

export interface CandidateFacts {
  attendancePct: number;
  assessmentScore: number;
  practicalPassed: boolean;
}

export interface RuleResult {
  rule: 'MIN_ATTENDANCE' | 'MIN_ASSESSMENT_SCORE' | 'PRACTICAL_PASS';
  required: number | boolean;
  actual: number | boolean;
  passed: boolean;
}

export interface Evaluation {
  eligible: boolean;
  results: RuleResult[];
}

/** Pure: same rules + same facts -> same answer, forever. Boundaries are inclusive (>=). */
export function evaluateCandidate(rules: RuleSetRules, c: CandidateFacts): Evaluation {
  const results: RuleResult[] = [
    {
      rule: 'MIN_ATTENDANCE',
      required: rules.minAttendancePct,
      actual: c.attendancePct,
      passed: c.attendancePct >= rules.minAttendancePct,
    },
    {
      rule: 'MIN_ASSESSMENT_SCORE',
      required: rules.minAssessmentScore,
      actual: c.assessmentScore,
      passed: c.assessmentScore >= rules.minAssessmentScore,
    },
  ];
  if (rules.requirePracticalPass) {
    results.push({ rule: 'PRACTICAL_PASS', required: true, actual: c.practicalPassed, passed: c.practicalPassed });
  }
  return { eligible: results.every((r) => r.passed), results };
}

/** Human-readable "why not" for the centre. */
export function explain(e: Evaluation): string {
  const failed = e.results.filter((r) => !r.passed);
  if (failed.length === 0) return 'Meets all course rules';
  return failed
    .map((r) =>
      r.rule === 'PRACTICAL_PASS'
        ? 'Practical not passed'
        : `${r.rule === 'MIN_ATTENDANCE' ? 'Attendance' : 'Assessment score'} ${r.actual} below required ${r.required}`,
    )
    .join('; ');
}
