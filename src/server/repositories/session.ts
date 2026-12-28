/**
 * Session repository — database operations for the sessions table.
 */

import { createHash, randomBytes } from 'node:crypto';
import { and, eq, lt, ne } from 'drizzle-orm';
import type { Database, TransactionalDatabase } from '../db/connection.js';
import { sessions, users } from '../db/schema.js';
import type { ThemePreference } from '../../config/themeStorage.js';

export type SessionRow = typeof sessions.$inferSelect;

export interface SessionWithUser {
  session: SessionRow;
  user: {
    id: string;
    username: string;
    displayName: string;
    roles: string[];
    email: string | null;
    active: boolean;
    themePreference: ThemePreference;
    pushMuted: boolean;
  };
}

/** What `sessions.token_hash` holds for a token (AC-838, ADR-0005 § Decision). */
export function hashSessionToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/**
 * Create a new session for a user. Returns the token: only its hash is
 * stored, so it cannot be read back later.
 */
export async function createSession(
  db: Database,
  userId: string,
  expiresAt: Date,
): Promise<string> {
  const token = randomBytes(32).toString('hex');
  await db.insert(sessions).values({ userId, tokenHash: hashSessionToken(token), expiresAt });
  return token;
}

/**
 * Find a session by token, joined with the user to check active status.
 */
export async function findSession(db: Database, token: string): Promise<SessionWithUser | null> {
  const rows = await db
    .select({
      session: sessions,
      user: {
        id: users.id,
        username: users.username,
        displayName: users.displayName,
        roles: users.roles,
        email: users.email,
        active: users.active,
        themePreference: users.themePreference,
        pushMuted: users.pushMuted,
      },
    })
    .from(sessions)
    .innerJoin(users, eq(sessions.userId, users.id))
    .where(eq(sessions.tokenHash, hashSessionToken(token)))
    .limit(1);

  const row = rows[0];
  if (!row) return null;
  return {
    session: row.session,
    user: {
      ...row.user,
      // DB CHECK `users_valid_theme_preference` guarantees the column is
      // always one of the three literals — narrow the raw text type to the
      // domain union for downstream type safety.
      themePreference: row.user.themePreference as ThemePreference,
    },
  };
}

/**
 * Delete a session by token (logout).
 */
export async function deleteSession(db: TransactionalDatabase, token: string): Promise<void> {
  await db.delete(sessions).where(eq(sessions.tokenHash, hashSessionToken(token)));
}

/**
 * Delete all sessions for a user, optionally excluding a specific token
 * (e.g. the current session on password change).
 */
export async function deleteSessionsByUserId(
  db: TransactionalDatabase,
  userId: string,
  excludeToken?: string,
): Promise<void> {
  const condition = excludeToken
    ? and(eq(sessions.userId, userId), ne(sessions.tokenHash, hashSessionToken(excludeToken)))
    : eq(sessions.userId, userId);
  await db.delete(sessions).where(condition);
}

/**
 * Delete all expired sessions. Intended to be called from a periodic
 * cleanup job or at startup.
 */
export async function deleteExpiredSessions(db: Database): Promise<number> {
  const deleted = await db
    .delete(sessions)
    .where(lt(sessions.expiresAt, new Date()))
    .returning({ id: sessions.id });
  return deleted.length;
}
