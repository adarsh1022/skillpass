import { HttpError, requireAuth, signAccessToken } from '@skillpass/service-kit';
import { Router } from 'express';
import { z } from 'zod';
import { getDummyHash, verifyPassword } from './password';
import { publicUser, type UserStore } from './users';

export interface AuthRouteDeps {
  users: UserStore;
  jwtSecret: string;
  tokenTtlSeconds: number;
}

const loginBody = z
  .object({
    email: z.string().trim().toLowerCase().email().max(254),
    password: z.string().min(1).max(256),
  })
  .strict();

const invalidCredentials = () => new HttpError(401, 'INVALID_CREDENTIALS', 'Invalid email or password');

/**
 * POST /api/v1/auth/login  email + password -> short-lived HS256 access token (ADR-009)
 * GET  /api/v1/auth/me     current identity and scope (re-read from the DB: a deactivated
 *                          account is refused even while its token is still unexpired here)
 */
export function authRouter(deps: AuthRouteDeps): Router {
  const router = Router();
  const authenticate = requireAuth({ secret: deps.jwtSecret });

  router.post('/api/v1/auth/login', async (req, res) => {
    const { email, password } = loginBody.parse(req.body);
    const user = await deps.users.findByEmail(email);
    // Always run scrypt, even for unknown emails, so timing does not reveal which accounts exist.
    const passwordOk = await verifyPassword(password, user?.passwordHash ?? (await getDummyHash()));

    if (!user || !passwordOk || !user.active) {
      const reason = !user ? 'unknown_email' : !passwordOk ? 'wrong_password' : 'inactive';
      req.log.info({ reason, ...(user ? { userId: user.id } : {}) }, 'login failed');
      throw invalidCredentials(); // one generic answer for every case
    }

    const signed = signAccessToken(
      {
        sub: user.id,
        role: user.role,
        ...(user.trainingCenterId ? { trainingCenterId: user.trainingCenterId } : {}),
        ...(user.districtCode ? { districtCode: user.districtCode } : {}),
      },
      { secret: deps.jwtSecret, ttlSeconds: deps.tokenTtlSeconds },
    );
    req.log.info({ userId: user.id, role: user.role }, 'login succeeded');
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      accessToken: signed.token,
      tokenType: 'Bearer',
      expiresIn: deps.tokenTtlSeconds,
      expiresAt: signed.expiresAt.toISOString(),
      user: publicUser(user),
    });
  });

  router.get('/api/v1/auth/me', authenticate, async (req, res) => {
    const claims = req.auth!;
    const user = await deps.users.findById(claims.sub);
    if (!user || !user.active) throw HttpError.unauthorized('Account is no longer active');
    res.json({
      user: publicUser(user),
      token: {
        role: claims.role,
        trainingCenterId: claims.trainingCenterId ?? null,
        districtCode: claims.districtCode ?? null,
        expiresAt: new Date(claims.exp * 1000).toISOString(),
      },
    });
  });

  return router;
}
