/**
 * Dev/demo seed: training centers in two districts and one user per role, including TWO
 * district officers in the same district (the default requiredDistrictApprovals is 2) and
 * one in a second district (for wrong-district RBAC tests).
 *
 *   npm run db:seed -w @skillpass/workflow-service      (reads services/workflow-service/.env)
 *
 * Idempotent: upserts by unique code / email, and resets seeded passwords to SEED_PASSWORD.
 * Refuses to run with NODE_ENV=production unless SEED_ALLOW_PRODUCTION=true.
 */
import { createLogger } from '@skillpass/service-kit';
import { createPrismaClient } from '../db';
import { hashPassword } from '../auth/password';

const CENTERS = [
  { code: 'TC-PUN-01', name: 'Pune Skills Centre', districtCode: 'MH-PUN', stateCode: 'MH' },
  { code: 'TC-NAG-01', name: 'Nagpur Skills Centre', districtCode: 'MH-NAG', stateCode: 'MH' },
] as const;

type SeedUser = {
  email: string;
  fullName: string;
  role: 'SYSTEM_ADMIN' | 'TRAINING_CENTER_ADMIN' | 'DISTRICT_OFFICER' | 'STATE_OFFICER' | 'QUALITY_OFFICER';
  centerCode?: (typeof CENTERS)[number]['code'];
  districtCode?: string;
};

const USERS: SeedUser[] = [
  { email: 'admin@skillpass.local', fullName: 'System Admin', role: 'SYSTEM_ADMIN' },
  { email: 'tc.pune@skillpass.local', fullName: 'Pune Centre Admin', role: 'TRAINING_CENTER_ADMIN', centerCode: 'TC-PUN-01' },
  { email: 'tc.nagpur@skillpass.local', fullName: 'Nagpur Centre Admin', role: 'TRAINING_CENTER_ADMIN', centerCode: 'TC-NAG-01' },
  { email: 'do1.pune@skillpass.local', fullName: 'Pune District Officer 1', role: 'DISTRICT_OFFICER', districtCode: 'MH-PUN' },
  { email: 'do2.pune@skillpass.local', fullName: 'Pune District Officer 2', role: 'DISTRICT_OFFICER', districtCode: 'MH-PUN' },
  { email: 'do.nagpur@skillpass.local', fullName: 'Nagpur District Officer', role: 'DISTRICT_OFFICER', districtCode: 'MH-NAG' },
  { email: 'state@skillpass.local', fullName: 'State Officer', role: 'STATE_OFFICER' },
  { email: 'state2@skillpass.local', fullName: 'State Officer 2 (checker)', role: 'STATE_OFFICER' },
  { email: 'quality@skillpass.local', fullName: 'Quality Team', role: 'QUALITY_OFFICER' },
];

const DEMO_COURSES = [
  { code: 'ELEC-101', name: 'Electrician Level 1', rules: { minAttendancePct: 75, minAssessmentScore: 40, requirePracticalPass: true } },
  { code: 'TAIL-101', name: 'Tailoring Basics', rules: { minAttendancePct: 70, minAssessmentScore: 35, requirePracticalPass: false } },
];

async function seed(): Promise<void> {
  const logger = createLogger({ service: 'workflow-seed' });
  if (process.env.NODE_ENV === 'production' && process.env.SEED_ALLOW_PRODUCTION !== 'true') {
    throw new Error('Refusing to seed with NODE_ENV=production (set SEED_ALLOW_PRODUCTION=true to override)');
  }
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error('DATABASE_URL is required');
  const password = process.env.SEED_PASSWORD ?? 'SkillPass#dev1';
  if (password.length < 8) throw new Error('SEED_PASSWORD must be at least 8 characters');

  const prisma = createPrismaClient(databaseUrl, logger);
  try {
    const passwordHash = await hashPassword(password);
    await prisma.$transaction(async (tx) => {
      const centerIds = new Map<string, string>();
      for (const c of CENTERS) {
        const row = await tx.trainingCenter.upsert({
          where: { code: c.code },
          create: c,
          update: { name: c.name, districtCode: c.districtCode, stateCode: c.stateCode },
        });
        centerIds.set(c.code, row.id);
      }
      for (const u of USERS) {
        const data = {
          fullName: u.fullName,
          passwordHash,
          role: u.role,
          trainingCenterId: u.centerCode ? centerIds.get(u.centerCode)! : null,
          districtCode: u.districtCode ?? null,
          active: true,
        };
        await tx.user.upsert({ where: { email: u.email.toLowerCase() }, create: { email: u.email.toLowerCase(), ...data }, update: data });
      }

      // Demo course with an ACTIVE v1 rule set (only if the course has no rules yet: the state
      // office owns later versions, re-seeding must not create new ones).
      const state = await tx.user.findUniqueOrThrow({ where: { email: 'state@skillpass.local' } });
      for (const course of DEMO_COURSES) {
        await tx.course.upsert({ where: { code: course.code }, create: { code: course.code, name: course.name }, update: { name: course.name } });
        const hasRules = await tx.courseRuleSet.count({ where: { courseCode: course.code } });
        if (hasRules === 0) {
          await tx.courseRuleSet.create({
            data: { courseCode: course.code, version: 1, status: 'ACTIVE', rules: course.rules, createdById: state.id, activatedAt: new Date() },
          });
        }
      }
    });
    logger.info(
      { centers: CENTERS.map((c) => c.code), users: USERS.map((u) => `${u.email} (${u.role})`) },
      'seed complete; every seeded user has the SEED_PASSWORD (default documented in README)',
    );
  } finally {
    await prisma.$disconnect();
  }
}

seed().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
