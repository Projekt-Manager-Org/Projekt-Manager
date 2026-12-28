/**
 * Integration tests: the next project number (data-model.md §5.1, #1512).
 *
 * Each case but the last asks the service at an instant in a year of its own,
 * past the seed's, so the cases do not see each other's projects. Who may ask:
 * access-gate.test.ts.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { startApp, stopApp, login, authGet, authPost, getDb } from '../../test/api-helpers.js';
import { SEED_DEFAULT_PASSWORD, SEED_USERS } from '../../test/seedAssumptions.js';
import { calendarDateDE } from '../../domain/dateFormat.js';
import { customers, projects } from '../db/schema.js';
import { ProjectCrudService } from '../services/project.js';

let customerId: string;

async function store(numbers: string[], deleted = false): Promise<void> {
  await getDb()
    .insert(projects)
    .values(numbers.map((number) => ({ number, title: number, customerId, deleted })));
}
const nextAt = (instant: string) =>
  new ProjectCrudService(getDb()).nextProjectNumber(new Date(instant));
const nextIn = (year: number) => nextAt(`${year}-06-15T12:00:00Z`);

beforeAll(async () => {
  await startApp();
  const [customer] = await getDb().select({ id: customers.id }).from(customers).limit(1);
  customerId = customer!.id;
});
afterAll(stopApp);

describe('the next project number (#1512)', () => {
  it.each<[string, number, string[], string | null]>([
    ['starts at 001, whatever other years hold', 2051, ['2050-500', '2052-500'], '2051-001'],
    ['compares as a number, not as text', 2053, ['2053-9', '2053-10'], '2053-011'],
    ['grows past three digits', 2054, ['2054-999'], '2054-1000'],
    ['keeps the digits of the highest number', 2055, ['2055-0042', '2055-007'], '2055-0043'],
    [
      'ignores every other format',
      2056,
      [
        '2056-003',
        '2056-12a',
        '2056-',
        '2056-1-90',
        ' 2056-91',
        '2056-92 ',
        '2-2056-93',
        '2056/94',
      ],
      '2056-004',
    ],
    ['counts on from a date typed as the number', 2057, ['2057-20570815001'], '2057-20570815002'],
    ['is none where it would not fit the field', 2058, ['2058-999999999999999'], null],
  ])('%s', async (_, year, stored, next) => {
    await store(stored);
    expect(await nextIn(year)).toBe(next);
  });

  it('counts archived projects', async () => {
    await store(['2060-004']);
    await store(['2060-005'], true);
    expect(await nextIn(2060)).toBe('2060-006');
  });

  it('takes the year in Germany at the turn of the year', async () => {
    await store(['2061-100', '2062-007']);
    // 00:30 CET on 2062-01-01.
    expect(await nextAt('2061-12-31T23:30:00Z')).toBe('2062-008');
  });

  it('is served for the current year', async () => {
    const token = await login(SEED_USERS.office.username, SEED_DEFAULT_PASSWORD);
    const year = calendarDateDE(new Date()).slice(0, 4);
    const created = await authPost(token, '/api/projects', {
      number: `${year}-500`,
      title: 'Höchste Nummer',
      customerId,
    });
    expect(created.statusCode).toBe(201);

    const res = await authGet(token, '/api/projects/next-number');

    expect(res.json()).toEqual({ number: `${year}-501` });
  });
});
