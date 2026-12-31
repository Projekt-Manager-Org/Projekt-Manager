/**
 * AC-368 — the SQL of `scripts/ops/restore-backup.sh`, on a real database: the
 * invoice numbering after a restore, checked with the app's own allocation,
 * and what the restored database reports as known. The script around it:
 * `scripts/__tests__/restore-backup.test.sh`.
 *
 * Requires `jq`, as the script does.
 */

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { sql } from 'drizzle-orm';
import { startApp, stopApp, getDb, login, projectIdsInStatus } from '../../test/api-helpers.js';
import { photoInitBody } from '../../test/fixtures/attachmentInit.js';
import { initAttachment, uploadAttachment } from '../../test/fixtures/attachmentUpload.js';
import { SEED_DEFAULT_PASSWORD, SEED_USERS } from '../../test/seedAssumptions.js';
import { calendarDateDE } from '../../domain/dateFormat.js';
import type { TransactionalDatabase } from '../db/connection.js';
import { allocateNextSequenceValue } from '../repositories/invoice-read.js';

const LIB = path.resolve('scripts/ops/lib');
const thisYear = Number(calendarDateDE(new Date()).slice(0, 4));

interface RecoveredEntry {
  key: string;
  versionId: string;
  lastModified: string;
  outcome: 'recovered' | 'failed';
  file?: string;
  invoiceNumber?: string;
}

function pdf(invoiceNumber?: string, outcome: RecoveredEntry['outcome'] = 'recovered') {
  const id = crypto.randomUUID();
  return {
    key: `invoices/p1/${id}.orig`,
    versionId: id,
    lastModified: '2026-04-17T05:30:00.000Z',
    outcome,
    ...(invoiceNumber ? { invoiceNumber } : {}),
  };
}

function jq(args: string[], input: unknown): string {
  return execFileSync('jq', args, { input: JSON.stringify(input), encoding: 'utf8' });
}

const numberingSql = (index: RecoveredEntry[], fromYear: number) =>
  jq(['-r', '--argjson', 'year', String(fromYear), '-f', `${LIB}/invoice-numbering.jq`], index);

/** Runs `work` in a transaction that is always rolled back. */
async function rolledBack(work: (tx: TransactionalDatabase) => Promise<void>): Promise<void> {
  const undo = new Error('undo');
  await expect(
    getDb().transaction(async (tx) => {
      await tx.execute(sql`DELETE FROM invoice_sequence`);
      await work(tx);
      throw undo;
    }),
  ).rejects.toBe(undo);
}

async function setNext(tx: TransactionalDatabase, year: number, kind: string, next: number) {
  await tx.execute(
    sql`INSERT INTO invoice_sequence (year, kind, next_value) VALUES (${year}, ${kind}, ${next})`,
  );
}

beforeAll(async () => {
  await startApp();
});

afterAll(async () => {
  await stopApp();
});

describe('AC-368: the invoice numbering after a restore', () => {
  it('goes on after the highest number of each year and kind, readable PDF or not', async () => {
    await rolledBack(async (tx) => {
      await setNext(tx, 2031, 'invoice', 5);
      await tx.execute(
        sql.raw(
          numberingSql(
            [
              pdf('RE-2031-0007'),
              pdf('RE-2031-0010', 'failed'),
              pdf('RE-2031-0009'),
              pdf('ST-2031-0003'),
              pdf('RE-2032-0001'),
            ],
            2031,
          ),
        ),
      );
      expect(await allocateNextSequenceValue(tx, 2031, 'invoice')).toBe(11);
      expect(await allocateNextSequenceValue(tx, 2031, 'storno')).toBe(4);
      expect(await allocateNextSequenceValue(tx, 2032, 'invoice')).toBe(2);
      expect(await allocateNextSequenceValue(tx, 2032, 'storno')).toBe(1);
    });
  });

  it('never goes back', async () => {
    await rolledBack(async (tx) => {
      await setNext(tx, 2031, 'invoice', 500);
      await tx.execute(sql.raw(numberingSql([pdf('RE-2031-0009')], 2031)));
      expect(await allocateNextSequenceValue(tx, 2031, 'invoice')).toBe(500);
    });
  });

  it('takes a number no sequence can hold for an unreadable one', async () => {
    await rolledBack(async (tx) => {
      await setNext(tx, thisYear, 'invoice', 20);
      const index = [pdf(`RE-${thisYear}-0020`), pdf(`RE-${thisYear}-99999999999999999999999`)];
      await tx.execute(sql.raw(numberingSql(index, thisYear)));
      expect(await allocateNextSequenceValue(tx, thisYear, 'invoice')).toBe(22);
    });
  });

  it('moves every sequence by the count of PDFs when one has no readable number', async () => {
    await rolledBack(async (tx) => {
      await setNext(tx, thisYear, 'invoice', 20);
      await setNext(tx, thisYear, 'storno', 5);
      const index = [pdf(`RE-${thisYear}-0020`), pdf(undefined, 'failed'), pdf()];
      // From last year on: the backup was taken before New Year.
      await tx.execute(sql.raw(numberingSql(index, thisYear - 1)));
      expect(await allocateNextSequenceValue(tx, thisYear, 'invoice')).toBe(23);
      expect(await allocateNextSequenceValue(tx, thisYear, 'storno')).toBe(8);
      expect(await allocateNextSequenceValue(tx, thisYear - 1, 'invoice')).toBe(4);
    });
  });
});

describe('AC-368: the files a restored database knows', () => {
  it('counts finished uploads, not pending ones, whose rows the app deletes', async () => {
    const token = await login(SEED_USERS.owner.username, SEED_DEFAULT_PASSWORD);
    const [projectId] = await projectIdsInStatus(token, 'rechnung_faellig');
    const { init: ready } = await uploadAttachment(token, projectId!, photoInitBody());
    const pending = await initAttachment(token, projectId!, photoInitBody());

    const result = await getDb().execute(
      sql.raw(readFileSync(`${LIB}/restored-known.sql`, 'utf8')),
    );
    const known = JSON.stringify(
      (result.rows[0] as { json_build_object: unknown }).json_build_object,
    );
    const index = [
      ready.attachment.originalKey,
      ready.attachment.thumbKey!,
      pending.attachment.originalKey,
    ].map((key) => ({ ...pdf(), key, file: `files/${key}` }));
    const sorted = JSON.parse(
      jq(['--argjson', 'db', `[${known}]`, '-f', `${LIB}/restored-files.jq`], index),
    ) as { verdict: string }[];

    expect(sorted.map((e) => e.verdict)).toEqual(['in the database', 'in the database', 'upload']);
  });
});
