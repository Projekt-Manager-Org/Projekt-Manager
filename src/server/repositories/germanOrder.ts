import { sql, type SQL, type SQLWrapper } from 'drizzle-orm';

/**
 * Text in German alphabetical order: ä beside a, letter case ignored unless
 * all else is equal. The database's own order is by byte value (Alpine's C
 * library knows no other), which puts Ö after Z and a after Z.
 */
export const inGermanOrder = (text: SQLWrapper): SQL => sql`${text} COLLATE "de-x-icu"`;
