/**
 * Business data as a whole: the snapshot an export reads and the load into an
 * empty database (ADR-0018, data-model.md §5.8).
 *
 * The snapshot read opens its own transaction: its options are what make it
 * one consistent snapshot. The load runs in the caller's transaction; it takes
 * a `MutatingDatabase`, which `ImportService` gets as a named audit exemption
 * (ADR-0021).
 */

import { asc, eq, sql } from 'drizzle-orm';
import type { Database, MutatingDatabase, TransactionalDatabase } from '../db/connection.js';
import {
  attachments,
  companyProfile,
  customers,
  invoiceSequence,
  invoices,
  projectMessages,
  projects,
  projectWorkers,
  users,
} from '../db/schema.js';

/** Every row of the business data, in the export's deterministic order. */
export async function readBusinessSnapshot(db: Database) {
  return db.transaction(
    async (tx) => {
      // Sequential — drizzle runs each tx query on the same pg client, so
      // Promise.all here would trigger pg's "concurrent query" deprecation
      // warning without any real parallelism.
      const userRows = await tx.select().from(users).orderBy(asc(users.id));
      // Singleton table — one row enforced by UNIQUE(singleton) +
      // CHECK(singleton = true). The `ORDER BY id ASC` is defensive
      // uniformity: it costs nothing and pins ordering if a future
      // migration ever relaxes the singleton invariant.
      const companyProfileRows = await tx
        .select()
        .from(companyProfile)
        .orderBy(asc(companyProfile.id));
      const customerRows = await tx.select().from(customers).orderBy(asc(customers.id));
      const projectRows = await tx.select().from(projects).orderBy(asc(projects.id));
      const assignmentRows = await tx
        .select()
        .from(projectWorkers)
        .orderBy(asc(projectWorkers.projectId), asc(projectWorkers.userId));
      const messageRows = await tx.select().from(projectMessages).orderBy(asc(projectMessages.id));
      // Originals first, Stornos second: DESC on the boolean
      // `(cancellation_of IS NULL)` puts TRUE (originals) first.
      const invoiceRows = await tx
        .select()
        .from(invoices)
        .orderBy(sql`(${invoices.cancellationOf} IS NULL) DESC`, asc(invoices.id));
      const invoiceSequenceRows = await tx
        .select()
        .from(invoiceSequence)
        .orderBy(asc(invoiceSequence.year), asc(invoiceSequence.kind));
      // AC-909: only ready rows travel in the envelope. Pending rows
      // represent uncommitted uploads and are excluded by design. Without the
      // wrapped keys: 4.5 KB a row, too much to hold for every photo (#1548).
      const attachmentRows = await tx
        .select({
          id: attachments.id,
          projectId: attachments.projectId,
          kind: attachments.kind,
          label: attachments.label,
          filename: attachments.filename,
          mimeType: attachments.mimeType,
          sizeBytes: attachments.sizeBytes,
          createdAt: attachments.createdAt,
          createdBy: attachments.createdBy,
        })
        .from(attachments)
        .where(eq(attachments.status, 'ready'))
        .orderBy(asc(attachments.id));
      return {
        userRows,
        companyProfileRows,
        customerRows,
        projectRows,
        assignmentRows,
        messageRows,
        invoiceRows,
        invoiceSequenceRows,
        attachmentRows,
      };
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' },
  );
}

/**
 * Whether the database holds business data. `users` and `company_profile` do
 * not count: a migrated database always holds the company profile, and users
 * alone are no business data. A user already there with a loaded username
 * makes the load fail.
 */
export async function hasBusinessData(db: TransactionalDatabase): Promise<boolean> {
  const result = await db.execute<{ present: boolean }>(
    sql`SELECT
      EXISTS (SELECT 1 FROM customers)
      OR EXISTS (SELECT 1 FROM projects)
      OR EXISTS (SELECT 1 FROM invoices)
      OR EXISTS (SELECT 1 FROM attachments) AS present`,
  );
  return result.rows[0]?.present === true;
}

const MESSAGES_PER_INSERT = 1000;

export interface BusinessDataRows {
  users: (typeof users.$inferInsert)[];
  companyProfile: (typeof companyProfile.$inferInsert)[];
  customers: (typeof customers.$inferInsert)[];
  projects: (typeof projects.$inferInsert)[];
  projectWorkers: (typeof projectWorkers.$inferInsert)[];
  projectMessages: (typeof projectMessages.$inferInsert)[];
  invoiceSequence: (typeof invoiceSequence.$inferInsert)[];
  /** Originals and Stornos in any order: the self-FK is checked per statement. */
  invoices: (typeof invoices.$inferInsert)[];
}

/** Insert the rows, in the order the foreign keys demand. */
export async function insertBusinessData(
  tx: MutatingDatabase,
  rows: BusinessDataRows,
): Promise<void> {
  if (rows.users.length > 0) {
    await tx.insert(users).values(rows.users);
  }
  if (rows.companyProfile.length > 0) {
    // A singleton: the baseline seeds a placeholder row, which this replaces.
    await tx
      .insert(companyProfile)
      .values(rows.companyProfile)
      .onConflictDoUpdate({
        target: companyProfile.singleton,
        set: {
          id: sql`excluded.id`,
          companyName: sql`excluded.company_name`,
          address: sql`excluded.address`,
          taxId: sql`excluded.tax_id`,
          ustId: sql`excluded.ust_id`,
          iban: sql`excluded.iban`,
          accentColor: sql`excluded.accent_color`,
          footerText: sql`excluded.footer_text`,
          defaultTaxMode: sql`excluded.default_tax_mode`,
          updatedAt: sql`excluded.updated_at`,
          updatedBy: sql`excluded.updated_by`,
        },
      });
  }
  if (rows.customers.length > 0) {
    await tx.insert(customers).values(rows.customers);
  }
  if (rows.projects.length > 0) {
    await tx.insert(projects).values(rows.projects);
  }
  if (rows.projectWorkers.length > 0) {
    await tx.insert(projectWorkers).values(rows.projectWorkers);
  }
  // In parts: one statement takes at most 65,535 parameters, and years of
  // messages exceed that.
  for (let i = 0; i < rows.projectMessages.length; i += MESSAGES_PER_INSERT) {
    await tx.insert(projectMessages).values(rows.projectMessages.slice(i, i + MESSAGES_PER_INSERT));
  }
  if (rows.invoiceSequence.length > 0) {
    await tx.insert(invoiceSequence).values(rows.invoiceSequence);
  }
  if (rows.invoices.length > 0) {
    await tx.insert(invoices).values(rows.invoices);
  }
}
