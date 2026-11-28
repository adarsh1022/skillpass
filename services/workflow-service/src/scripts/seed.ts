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
  role: 'SYSTEM_ADMIN' | 'TRAINING_CENTER_ADMIN' | 'DISTRICT_OFFICER' | 'STATE_OFFICER';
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
