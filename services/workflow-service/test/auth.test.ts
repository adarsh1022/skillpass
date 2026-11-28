import { createLogger, signAccessToken, verifyAccessToken } from '@skillpass/service-kit';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';
import { SERVICE_NAME, createApp } from '../src/app';
import { hashPassword, verifyPassword } from '../src/auth/password';
import type { UserRecord, UserStore } from '../src/auth/users';

const SECRET = 'test-secret-0123456789abcdef0123456789';
const PASSWORD = 'correct horse battery';
const logger = createLogger({ service: SERVICE_NAME, level: 'silent' });
const up = async () => undefined;

const users = new Map<string, UserRecord>();
const store: UserStore = {
  findByEmail: async (email) => [...users.values()].find((u) => u.email === email) ?? null,
  findById: async (id) => users.get(id) ?? null,
};

function addUser(u: Omit<UserRecord, 'passwordHash' | 'active' | 'fullName'> & { active?: boolean }, hash: string) {
  users.set(u.id, { fullName: u.email, active: true, passwordHash: hash, ...u });
}

const app = () =>
  createApp({
    logger,
    readinessChecks: { postgres: up, rabbitmq: up },
    auth: { users: store, jwtSecret: SECRET, tokenTtlSeconds: 900 },
  });

beforeAll(async () => {
  const hash = await hashPassword(PASSWORD);
  addUser({ id: '11111111-1111-4111-8111-111111111111', email: 'do1.pune@skillpass.local', role: 'DISTRICT_OFFICER', trainingCenterId: null, districtCode: 'MH-PUN' }, hash);
  addUser({ id: '22222222-2222-4222-8222-222222222222', email: 'tc.pune@skillpass.local', role: 'TRAINING_CENTER_ADMIN', trainingCenterId: '33333333-3333-4333-8333-333333333333', districtCode: null }, hash);
  addUser({ id: '44444444-4444-4444-8444-444444444444', email: 'gone@skillpass.local', role: 'STATE_OFFICER', trainingCenterId: null, districtCode: null, active: false }, hash);
});

describe('password hashing (scrypt)', () => {
  it('verifies the right password and rejects a wrong one', async () => {
    const h = await hashPassword(PASSWORD);
    expect(h).toMatch(/^scrypt\$16384\$8\$1\$/);
    await expect(verifyPassword(PASSWORD, h)).resolves.toBe(true);
    await expect(verifyPassword('wrong password', h)).resolves.toBe(false);
  });

  it('salts every hash', async () => {
    expect(await hashPassword(PASSWORD)).not.toBe(await hashPassword(PASSWORD));
  });

  it('returns false (never throws) for malformed or hostile stored hashes', async () => {
    for (const bad of ['', 'plain', 'bcrypt$1$2$3$4$5', 'scrypt$abc$8$1$c2FsdA==$aGFzaA==', 'scrypt$1073741824$8$1$c2FsdA==$aGFzaA==', 'scrypt$16384$8$1$$']) {
      await expect(verifyPassword(PASSWORD, bad)).resolves.toBe(false);
    }
  });

  it('refuses to hash short passwords', async () => {
    await expect(hashPassword('short')).rejects.toThrow();
  });
});

describe('POST /api/v1/auth/login', () => {
  it('returns a verifiable token carrying role and scope', async () => {
    const res = await request(app()).post('/api/v1/auth/login').send({ email: 'DO1.Pune@skillpass.local ', password: PASSWORD });
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toMatchObject({ tokenType: 'Bearer', expiresIn: 900, user: { role: 'DISTRICT_OFFICER', districtCode: 'MH-PUN' } });
    expect(res.body.user).not.toHaveProperty('passwordHash');
    const claims = verifyAccessToken(res.body.accessToken, { secret: SECRET });
    expect(claims).toMatchObject({ sub: '11111111-1111-4111-8111-111111111111', role: 'DISTRICT_OFFICER', districtCode: 'MH-PUN' });
    expect(claims).not.toHaveProperty('trainingCenterId');
  });

  it('wrong password, unknown email and inactive account all get the same 401', async () => {
    const attempts = [
      { email: 'do1.pune@skillpass.local', password: 'nope-nope' },
      { email: 'nobody@skillpass.local', password: PASSWORD },
      { email: 'gone@skillpass.local', password: PASSWORD },
    ];
    const bodies = [];
    for (const a of attempts) {
      const res = await request(app()).post('/api/v1/auth/login').send(a);
      expect(res.status).toBe(401);
      bodies.push({ code: res.body.error.code, message: res.body.error.message });
    }
    expect(new Set(bodies.map((b) => JSON.stringify(b))).size).toBe(1);
    expect(bodies[0]).toEqual({ code: 'INVALID_CREDENTIALS', message: 'Invalid email or password' });
  });

  it('validates the body (400) and rejects unknown fields', async () => {
    expect((await request(app()).post('/api/v1/auth/login').send({ email: 'not-an-email', password: 'x' })).status).toBe(400);
    expect((await request(app()).post('/api/v1/auth/login').send({ email: 'a@b.co', password: 'x', role: 'SYSTEM_ADMIN' })).status).toBe(
      400,
    );
  });
});

describe('GET /api/v1/auth/me', () => {
  const token = (sub: string, role: 'DISTRICT_OFFICER' | 'STATE_OFFICER', extra: Record<string, string> = {}, now?: number) =>
    signAccessToken({ sub, role, ...extra }, { secret: SECRET, ttlSeconds: 60, ...(now ? { now } : {}) }).token;

  it('401 without a token, 401 with an expired one', async () => {
    expect((await request(app()).get('/api/v1/auth/me')).status).toBe(401);
    const expired = token('11111111-1111-4111-8111-111111111111', 'DISTRICT_OFFICER', { districtCode: 'MH-PUN' }, Math.floor(Date.now() / 1000) - 3600);
    const res = await request(app()).get('/api/v1/auth/me').set('Authorization', `Bearer ${expired}`);
    expect(res.status).toBe(401);
    expect(res.body.error.details.reason).toBe('TOKEN_EXPIRED');
  });

  it('returns identity and token scope', async () => {
    const t = token('11111111-1111-4111-8111-111111111111', 'DISTRICT_OFFICER', { districtCode: 'MH-PUN' });
    const res = await request(app()).get('/api/v1/auth/me').set('Authorization', `Bearer ${t}`);
    expect(res.status).toBe(200);
    expect(res.body.user).toMatchObject({ email: 'do1.pune@skillpass.local', role: 'DISTRICT_OFFICER' });
    expect(res.body.token).toMatchObject({ role: 'DISTRICT_OFFICER', districtCode: 'MH-PUN', trainingCenterId: null });
  });

  it('a still-valid token for a deactivated account is refused', async () => {
    const t = token('44444444-4444-4444-8444-444444444444', 'STATE_OFFICER');
    expect((await request(app()).get('/api/v1/auth/me').set('Authorization', `Bearer ${t}`)).status).toBe(401);
  });
});

describe('readiness', () => {
  it('a failing outbox relay degrades but does not un-ready the service', async () => {
    const res = await request(
      createApp({
        logger,
        readinessChecks: { postgres: up, rabbitmq: up },
        optionalReadinessChecks: {
          outbox: async () => {
            throw new Error('publishing failing (3x)');
          },
        },
      }),
    ).get('/health/ready');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('degraded');
    expect(res.body.checks.outbox).toMatchObject({ status: 'down', critical: false });
  });
});
