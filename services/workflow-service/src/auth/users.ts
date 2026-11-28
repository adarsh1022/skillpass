import type { Role } from '@skillpass/service-kit';
import type { Db } from '../db';

export interface UserRecord {
  id: string;
  email: string;
  fullName: string;
  passwordHash: string;
  role: Role;
  trainingCenterId: string | null;
  districtCode: string | null;
  active: boolean;
}

/** What the auth routes need from storage. Prisma in production, an in-memory map in tests. */
export interface UserStore {
  findByEmail(email: string): Promise<UserRecord | null>;
  findById(id: string): Promise<UserRecord | null>;
}

const select = {
  id: true,
  email: true,
  fullName: true,
  passwordHash: true,
  role: true,
  trainingCenterId: true,
  districtCode: true,
  active: true,
} as const;

export function prismaUserStore(db: Db): UserStore {
  return {
    findByEmail: (email) => db.user.findUnique({ where: { email }, select }),
    findById: (id) => db.user.findUnique({ where: { id }, select }),
  };
}

/** The only user shape that ever leaves the service: never the password hash. */
export function publicUser(u: UserRecord) {
  return {
    id: u.id,
    email: u.email,
    fullName: u.fullName,
    role: u.role,
    trainingCenterId: u.trainingCenterId,
    districtCode: u.districtCode,
  };
}
