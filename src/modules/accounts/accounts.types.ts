import type { UserRole } from '../../types/session';

export type User = {
  id: number;
  email: string;
  name: string | null;
  phone: string | null;
  role: UserRole;
  createdAt: Date;
};

export type OtpRecord = {
  email: string;
  codeHash: string;
  expiresAt: Date;
  failedAttempts: number;
  lockedUntil: Date | null;
};
