export type UserRole = 'user' | 'admin';

/** Who is signed in: read from the nv_session JWT by the auth middleware. */
export type SessionUser = { id: number; role: UserRole };
