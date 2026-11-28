import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import type { RequestHandler, Response } from 'express';
import { z } from 'zod';
import { HttpError } from './errors';

/**
 * Staff authentication (ADR-009, ADR-020): HS256 JWTs issued by workflow-service and verified
 * locally by every service with the shared JWT_SECRET. Implemented on node:crypto (no JWT
 * library) and deliberately narrow: exactly one algorithm, fixed issuer and audience.
 */

export const ROLES = ['SYSTEM_ADMIN', 'TRAINING_CENTER_ADMIN', 'DISTRICT_OFFICER', 'STATE_OFFICER', 'QUALITY_OFFICER'] as const;
export type Role = (typeof ROLES)[number];

export const TOKEN_ISSUER = 'skillpass.workflow-service';
export const TOKEN_AUDIENCE = 'skillpass.staff';
export const MIN_JWT_SECRET_LENGTH = 32;
const MAX_TOKEN_LENGTH = 8_192;

/** Every service's env schema merges this (`envSchema = baseEnvSchema.merge(authEnvSchema)`). */
export const authEnvSchema = z.object({
  JWT_SECRET: z.string().min(MIN_JWT_SECRET_LENGTH, `must be at least ${MIN_JWT_SECRET_LENGTH} characters`),
});

const staffIdentitySchema = z
  .object({
    sub: z.string().uuid(),
    role: z.enum(ROLES),
    trainingCenterId: z.string().uuid().optional(),
    districtCode: z.string().min(1).max(64).optional(),
  })
  // Same rule as the DB check ck_users_role_scope: scoped roles must carry their scope.
  .superRefine((v, ctx) => {
    if (v.role === 'TRAINING_CENTER_ADMIN' && !v.trainingCenterId) {
      ctx.addIssue({ code: 'custom', path: ['trainingCenterId'], message: 'required for TRAINING_CENTER_ADMIN' });
    }
    if (v.role === 'DISTRICT_OFFICER' && !v.districtCode) {
      ctx.addIssue({ code: 'custom', path: ['districtCode'], message: 'required for DISTRICT_OFFICER' });
    }
  });

export type StaffIdentity = z.infer<typeof staffIdentitySchema>;

const claimsSchema = z.intersection(
  staffIdentitySchema,
  z.object({
    iss: z.literal(TOKEN_ISSUER),
    aud: z.literal(TOKEN_AUDIENCE),
    iat: z.number().int().nonnegative(),
    exp: z.number().int().positive(),
    nbf: z.number().int().nonnegative().optional(),
    jti: z.string().max(128).optional(),
  }),
);

export type AccessTokenClaims = z.infer<typeof claimsSchema>;

export type AuthErrorCode =
  | 'TOKEN_MALFORMED'
  | 'TOKEN_UNSUPPORTED_ALG'
  | 'TOKEN_BAD_SIGNATURE'
  | 'TOKEN_EXPIRED'
  | 'TOKEN_NOT_YET_VALID'
  | 'TOKEN_INVALID_CLAIMS';

export class AuthError extends Error {
  override name = 'AuthError';
  constructor(
    readonly code: AuthErrorCode,
    message: string,
  ) {
    super(message);
  }
}

const b64url = (data: string | Buffer) => Buffer.from(data).toString('base64url');
const B64URL_SEGMENT = /^[A-Za-z0-9_-]+$/;

function assertSecret(secret: string): void {
  if (typeof secret !== 'string' || secret.length < MIN_JWT_SECRET_LENGTH) {
    throw new Error(`JWT secret must be at least ${MIN_JWT_SECRET_LENGTH} characters`);
  }
}

function hmac(secret: string, signingInput: string): Buffer {
  return createHmac('sha256', secret).update(signingInput).digest();
}

const nowSeconds = () => Math.floor(Date.now() / 1000);

export interface SignOptions {
  secret: string;
  ttlSeconds: number;
  /** Override "now" (seconds since epoch); tests only. */
  now?: number;
}

export interface SignedToken {
  token: string;
  expiresAt: Date;
  claims: AccessTokenClaims;
}

/** Issue an access token. Throws if the identity is inconsistent (e.g. TC admin without center). */
export function signAccessToken(identity: StaffIdentity, opts: SignOptions): SignedToken {
  assertSecret(opts.secret);
  if (!Number.isInteger(opts.ttlSeconds) || opts.ttlSeconds < 1 || opts.ttlSeconds > 86_400) {
    throw new Error('ttlSeconds must be an integer between 1 and 86400');
  }
  const id = staffIdentitySchema.parse(identity);
  const iat = opts.now ?? nowSeconds();
  const claims: AccessTokenClaims = {
    ...id,
    iss: TOKEN_ISSUER,
    aud: TOKEN_AUDIENCE,
    iat,
    exp: iat + opts.ttlSeconds,
    jti: randomUUID(),
  };
  const signingInput = `${b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))}.${b64url(JSON.stringify(claims))}`;
  const token = `${signingInput}.${hmac(opts.secret, signingInput).toString('base64url')}`;
  return { token, claims, expiresAt: new Date(claims.exp * 1000) };
}

export interface VerifyOptions {
  secret: string;
  /** Allowed clock skew between services, in seconds. Default 5. */
  clockToleranceSeconds?: number;
  now?: number;
}

function decodeJsonSegment(segment: string): unknown {
  try {
    return JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'));
  } catch {
    throw new AuthError('TOKEN_MALFORMED', 'Token segment is not valid base64url JSON');
  }
}

/**
 * Verify signature first, then claims. Order matters: nothing from the payload is trusted
 * (or even parsed) until the signature over it has been checked in constant time.
 */
export function verifyAccessToken(token: string, opts: VerifyOptions): AccessTokenClaims {
  assertSecret(opts.secret);
  if (typeof token !== 'string' || token.length === 0 || token.length > MAX_TOKEN_LENGTH) {
    throw new AuthError('TOKEN_MALFORMED', 'Token missing or too long');
  }
  const parts = token.split('.');
  if (parts.length !== 3 || !parts.every((p) => B64URL_SEGMENT.test(p))) {
    throw new AuthError('TOKEN_MALFORMED', 'Token must have three base64url segments');
  }
  const [headerSeg, payloadSeg, signatureSeg] = parts as [string, string, string];

  const header = decodeJsonSegment(headerSeg) as Record<string, unknown> | null;
  if (!header || typeof header !== 'object') throw new AuthError('TOKEN_MALFORMED', 'Token header is not an object');
  // Only HS256. Rejects "none", RS256/HS256 confusion, and any header we do not understand.
  if (header.alg !== 'HS256') throw new AuthError('TOKEN_UNSUPPORTED_ALG', 'Unsupported token algorithm');
  if (header.typ !== undefined && header.typ !== 'JWT') throw new AuthError('TOKEN_MALFORMED', 'Unsupported token type');
  if (header.crit !== undefined) throw new AuthError('TOKEN_MALFORMED', 'Critical header parameters are not supported');

  const expected = hmac(opts.secret, `${headerSeg}.${payloadSeg}`);
  const provided = Buffer.from(signatureSeg, 'base64url');
  if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
    throw new AuthError('TOKEN_BAD_SIGNATURE', 'Token signature is invalid');
  }

  const parsed = claimsSchema.safeParse(decodeJsonSegment(payloadSeg));
  if (!parsed.success) throw new AuthError('TOKEN_INVALID_CLAIMS', 'Token claims are invalid');
  const claims = parsed.data;

  const now = opts.now ?? nowSeconds();
  const skew = opts.clockToleranceSeconds ?? 5;
  if (now >= claims.exp + skew) throw new AuthError('TOKEN_EXPIRED', 'Token has expired');
  if (claims.nbf !== undefined && claims.nbf > now + skew) {
    throw new AuthError('TOKEN_NOT_YET_VALID', 'Token is not valid yet');
  }
  if (claims.iat > now + skew) throw new AuthError('TOKEN_INVALID_CLAIMS', 'Token issued in the future');
  if (claims.exp <= claims.iat) throw new AuthError('TOKEN_INVALID_CLAIMS', 'Token expiry precedes issue time');
  return claims;
}

// ---------------------------------------------------------------- Express middleware

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      /** Set by `requireAuth` once the bearer token is verified. */
      auth?: AccessTokenClaims;
    }
  }
}

function unauthorized(res: Response, reason: AuthErrorCode | 'TOKEN_MISSING', message: string): HttpError {
  // RFC 6750 §3: tell the client how to authenticate, and why the token was refused.
  res.setHeader(
    'WWW-Authenticate',
    reason === 'TOKEN_MISSING' ? 'Bearer realm="skillpass"' : 'Bearer realm="skillpass", error="invalid_token"',
  );
  return new HttpError(401, 'UNAUTHORIZED', message, { reason });
}

const BEARER = /^Bearer[ ]+([A-Za-z0-9._-]+)$/i;

export interface RequireAuthOptions {
  secret: string;
  clockToleranceSeconds?: number;
}

/**
 * 401 unless the request carries a valid `Authorization: Bearer <JWT>`. On success sets
 * `req.auth` and rebinds `req.log` with `userId` and `role`, so every later log line of the
 * request says who made it.
 */
export function requireAuth(opts: RequireAuthOptions): RequestHandler {
  assertSecret(opts.secret);
  return (req, res, next) => {
    const header = req.header('authorization');
    if (!header) return next(unauthorized(res, 'TOKEN_MISSING', 'Missing bearer token'));
    const match = BEARER.exec(header.trim());
    if (!match) return next(unauthorized(res, 'TOKEN_MALFORMED', 'Authorization header must be "Bearer <token>"'));
    try {
      const claims = verifyAccessToken(match[1]!, opts);
      req.auth = claims;
      req.log = req.log.child({ userId: claims.sub, role: claims.role });
      return next();
    } catch (err) {
      if (err instanceof AuthError) {
        req.log.info({ reason: err.code }, 'access token rejected');
        return next(unauthorized(res, err.code, err.code === 'TOKEN_EXPIRED' ? 'Access token expired' : 'Invalid access token'));
      }
      return next(err);
    }
  };
}

/** 403 unless the authenticated caller has one of `roles`. Must run after `requireAuth`. */
export function requireRole(...roles: Role[]): RequestHandler {
  if (roles.length === 0) throw new Error('requireRole needs at least one role');
  const allowed = new Set<Role>(roles);
  return (req, _res, next) => {
    if (!req.auth) return next(HttpError.unauthorized());
    if (!allowed.has(req.auth.role)) {
      req.log.warn({ requiredRoles: roles }, 'forbidden: role not allowed');
      return next(HttpError.forbidden(`Requires role: ${roles.join(' or ')}`));
    }
    return next();
  };
}
