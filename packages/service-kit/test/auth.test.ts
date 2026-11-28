import { createHmac } from 'node:crypto';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import {
  AuthError,
  TOKEN_AUDIENCE,
  TOKEN_ISSUER,
  authEnvSchema,
  createHttpApp,
  createLogger,
  loadConfig,
  requireAuth,
  requireRole,
  signAccessToken,
  verifyAccessToken,
  type StaffIdentity,
} from '../src';

const SECRET = 'test-secret-0123456789abcdef0123456789';
const OTHER_SECRET = 'other-secret-0123456789abcdef012345678';
const logger = createLogger({ service: 'test', level: 'silent' });

const stateOfficer: StaffIdentity = { sub: '11111111-1111-4111-8111-111111111111', role: 'STATE_OFFICER' };
const tcAdmin: StaffIdentity = {
  sub: '22222222-2222-4222-8222-222222222222',
  role: 'TRAINING_CENTER_ADMIN',
  trainingCenterId: '33333333-3333-4333-8333-333333333333',
};

const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
/** Hand-build a token so tests can forge headers/claims the signer would never produce. */
function forge(header: unknown, claims: unknown, secret = SECRET): string {
  const input = `${b64(header)}.${b64(claims)}`;
  return `${input}.${createHmac('sha256', secret).update(input).digest('base64url')}`;
}
const now = () => Math.floor(Date.now() / 1000);
const validClaims = () => ({ ...stateOfficer, iss: TOKEN_ISSUER, aud: TOKEN_AUDIENCE, iat: now(), exp: now() + 600 });

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    if (err instanceof AuthError) return err.code;
    throw err;
  }
  throw new Error('expected AuthError');
}

describe('signAccessToken / verifyAccessToken', () => {
  it('round-trips identity and standard claims', () => {
    const { token, claims, expiresAt } = signAccessToken(tcAdmin, { secret: SECRET, ttlSeconds: 900 });
    const verified = verifyAccessToken(token, { secret: SECRET });
    expect(verified).toMatchObject({ ...tcAdmin, iss: TOKEN_ISSUER, aud: TOKEN_AUDIENCE });
    expect(verified.exp - verified.iat).toBe(900);
    expect(expiresAt.getTime()).toBe(claims.exp * 1000);
  });

  it('refuses to sign an identity missing its scope', () => {
    expect(() =>
      signAccessToken({ sub: tcAdmin.sub, role: 'TRAINING_CENTER_ADMIN' }, { secret: SECRET, ttlSeconds: 60 }),
    ).toThrow();
    expect(() =>
      signAccessToken({ sub: tcAdmin.sub, role: 'DISTRICT_OFFICER' }, { secret: SECRET, ttlSeconds: 60 }),
    ).toThrow();
  });

  it('refuses short secrets', () => {
    expect(() => signAccessToken(stateOfficer, { secret: 'short', ttlSeconds: 60 })).toThrow(/at least 32/);
  });

  it('rejects an expired token (after clock tolerance)', () => {
    const { token } = signAccessToken(stateOfficer, { secret: SECRET, ttlSeconds: 60, now: now() - 3600 });
    expect(codeOf(() => verifyAccessToken(token, { secret: SECRET }))).toBe('TOKEN_EXPIRED');
  });

  it('accepts a token within the clock tolerance', () => {
    const { token } = signAccessToken(stateOfficer, { secret: SECRET, ttlSeconds: 60, now: now() - 62 });
    expect(() => verifyAccessToken(token, { secret: SECRET, clockToleranceSeconds: 5 })).not.toThrow();
  });

  it('rejects a token signed with another secret', () => {
    const { token } = signAccessToken(stateOfficer, { secret: OTHER_SECRET, ttlSeconds: 60 });
    expect(codeOf(() => verifyAccessToken(token, { secret: SECRET }))).toBe('TOKEN_BAD_SIGNATURE');
  });

  it('rejects a tampered payload (role escalation)', () => {
    const { token } = signAccessToken(tcAdmin, { secret: SECRET, ttlSeconds: 60 });
    const [h, , s] = token.split('.');
    const escalated = b64({ ...validClaims(), role: 'SYSTEM_ADMIN' });
    expect(codeOf(() => verifyAccessToken(`${h}.${escalated}.${s}`, { secret: SECRET }))).toBe('TOKEN_BAD_SIGNATURE');
  });

  it('rejects alg "none" and other algorithms even with a valid-looking signature', () => {
    const unsigned = `${b64({ alg: 'none', typ: 'JWT' })}.${b64(validClaims())}.`;
    expect(codeOf(() => verifyAccessToken(unsigned, { secret: SECRET }))).toBe('TOKEN_MALFORMED');
    const noneSigned = forge({ alg: 'none' }, validClaims());
    expect(codeOf(() => verifyAccessToken(noneSigned, { secret: SECRET }))).toBe('TOKEN_UNSUPPORTED_ALG');
    const rs = forge({ alg: 'RS256' }, validClaims());
    expect(codeOf(() => verifyAccessToken(rs, { secret: SECRET }))).toBe('TOKEN_UNSUPPORTED_ALG');
  });

  it('rejects wrong issuer or audience even when correctly signed', () => {
    expect(codeOf(() => verifyAccessToken(forge({ alg: 'HS256' }, { ...validClaims(), iss: 'evil' }), { secret: SECRET }))).toBe(
      'TOKEN_INVALID_CLAIMS',
    );
    expect(codeOf(() => verifyAccessToken(forge({ alg: 'HS256' }, { ...validClaims(), aud: 'x' }), { secret: SECRET }))).toBe(
      'TOKEN_INVALID_CLAIMS',
    );
  });

  it('rejects signed claims with an unknown role or a missing scope', () => {
    const badRole = forge({ alg: 'HS256' }, { ...validClaims(), role: 'ROOT' });
    expect(codeOf(() => verifyAccessToken(badRole, { secret: SECRET }))).toBe('TOKEN_INVALID_CLAIMS');
    const unscoped = forge({ alg: 'HS256' }, { ...validClaims(), role: 'DISTRICT_OFFICER' });
    expect(codeOf(() => verifyAccessToken(unscoped, { secret: SECRET }))).toBe('TOKEN_INVALID_CLAIMS');
  });

  it('rejects not-yet-valid and future-issued tokens', () => {
    const nbf = forge({ alg: 'HS256' }, { ...validClaims(), nbf: now() + 600 });
    expect(codeOf(() => verifyAccessToken(nbf, { secret: SECRET }))).toBe('TOKEN_NOT_YET_VALID');
    const future = forge({ alg: 'HS256' }, { ...validClaims(), iat: now() + 600, exp: now() + 1200 });
    expect(codeOf(() => verifyAccessToken(future, { secret: SECRET }))).toBe('TOKEN_INVALID_CLAIMS');
  });

  it('rejects garbage', () => {
    for (const t of ['', 'abc', 'a.b', 'a.b.c.d', '!!.??.**', 'x'.repeat(9000)]) {
      expect(codeOf(() => verifyAccessToken(t, { secret: SECRET }))).toBe('TOKEN_MALFORMED');
    }
  });

  it('authEnvSchema enforces a minimum secret length', () => {
    expect(() => loadConfig(authEnvSchema, { JWT_SECRET: 'too-short' })).toThrow(/JWT_SECRET/);
    expect(loadConfig(authEnvSchema, { JWT_SECRET: SECRET }).JWT_SECRET).toBe(SECRET);
  });
});

describe('requireAuth / requireRole middleware', () => {
  const app = createHttpApp({
    service: 'test',
    logger,
    readinessChecks: {},
    routes: (a) => {
      a.get('/me', requireAuth({ secret: SECRET }), (req, res) => {
        res.json({ sub: req.auth!.sub, role: req.auth!.role });
      });
      a.get('/state-only', requireAuth({ secret: SECRET }), requireRole('STATE_OFFICER', 'SYSTEM_ADMIN'), (_req, res) => {
        res.json({ ok: true });
      });
      a.get('/role-without-auth', requireRole('STATE_OFFICER'), (_req, res) => {
        res.json({ ok: true });
      });
    },
  });
  const bearer = (identity: StaffIdentity, ttl = 60, at?: number) =>
    `Bearer ${signAccessToken(identity, { secret: SECRET, ttlSeconds: ttl, ...(at ? { now: at } : {}) }).token}`;

  it('missing token -> 401 with WWW-Authenticate', async () => {
    const res = await request(app).get('/me');
    expect(res.status).toBe(401);
    expect(res.body.error).toMatchObject({ code: 'UNAUTHORIZED', details: { reason: 'TOKEN_MISSING' } });
    expect(res.headers['www-authenticate']).toBe('Bearer realm="skillpass"');
  });

  it('malformed Authorization header -> 401', async () => {
    const res = await request(app).get('/me').set('Authorization', 'Basic dXNlcjpwdw==');
    expect(res.status).toBe(401);
    expect(res.body.error.details.reason).toBe('TOKEN_MALFORMED');
  });

  it('expired token -> 401 TOKEN_EXPIRED', async () => {
    const res = await request(app).get('/me').set('Authorization', bearer(stateOfficer, 60, now() - 3600));
    expect(res.status).toBe(401);
    expect(res.body.error.details.reason).toBe('TOKEN_EXPIRED');
    expect(res.headers['www-authenticate']).toContain('invalid_token');
  });

  it('token from another secret -> 401', async () => {
    const t = signAccessToken(stateOfficer, { secret: OTHER_SECRET, ttlSeconds: 60 }).token;
    const res = await request(app).get('/me').set('Authorization', `Bearer ${t}`);
    expect(res.status).toBe(401);
    expect(res.body.error.details.reason).toBe('TOKEN_BAD_SIGNATURE');
  });

  it('valid token -> identity on req.auth', async () => {
    const res = await request(app).get('/me').set('Authorization', bearer(tcAdmin));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ sub: tcAdmin.sub, role: 'TRAINING_CENTER_ADMIN' });
  });

  it('wrong role -> 403, right role -> 200', async () => {
    const denied = await request(app).get('/state-only').set('Authorization', bearer(tcAdmin));
    expect(denied.status).toBe(403);
    expect(denied.body.error.code).toBe('FORBIDDEN');
    const allowed = await request(app).get('/state-only').set('Authorization', bearer(stateOfficer));
    expect(allowed.status).toBe(200);
  });

  it('requireRole without requireAuth fails closed (401, never 200)', async () => {
    const res = await request(app).get('/role-without-auth');
    expect(res.status).toBe(401);
  });

  it('requireRole() with no roles is a programming error', () => {
    expect(() => requireRole()).toThrow();
  });
});
