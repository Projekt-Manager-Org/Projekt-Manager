/**
 * #1498: the lists the server sorts by a text are in German alphabetical
 * order, whatever the database's own collation.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { startApp, stopApp, login, authGet, authPost } from '../../test/api-helpers.js';
import { SEED_DEFAULT_PASSWORD, SEED_USERS } from '../../test/seedAssumptions.js';

// Stored in this order: neither the expected one nor its reverse.
const STORED = ['Öst', 'ac', 'Ze', 'Mü', 'Ab', 'Mz'];
const GERMAN = ['Ab', 'ac', 'Mü', 'Mz', 'Öst', 'Ze'];
// Every row carries its name as the end of one of its texts.
const MARK = 'Sortiert ';

describe('#1498: German alphabetical order', () => {
  let token: string;

  const create = async (path: string, body: Record<string, unknown>): Promise<string> => {
    const res = await authPost(token, path, body);
    expect(res.statusCode, res.body).toBe(201);
    return (res.json() as { id: string }).id;
  };

  beforeAll(async () => {
    await startApp();
    token = await login(SEED_USERS.owner.username, SEED_DEFAULT_PASSWORD);
    for (const [i, name] of STORED.entries()) {
      const customerId = await create('/api/customers', {
        name: `${MARK}${name}`,
        email: `${name}@example.de`,
        address: { street: 'Weg 1', zip: '50667', city: name },
      });
      await create('/api/projects', {
        number: `SORT-${i}`,
        title: `${MARK}${name}`,
        customerId,
      });
      await create('/api/users', {
        username: `${MARK}${name}`,
        displayName: `${MARK}${name}`,
        password: 'SecurePass123!',
        roles: ['worker'],
      });
    }
  });

  afterAll(async () => {
    await stopApp();
  });

  type Row = Record<string, unknown>;
  it.each<[string, string, (body: Record<string, Row[]>) => Row[], string]>([
    ['customers by name', '/api/customers?sortBy=name', (b) => b.customers!, 'name'],
    ['customers by email', '/api/customers?sortBy=email', (b) => b.customers!, 'name'],
    ['customers by city', '/api/customers?sortBy=city', (b) => b.customers!, 'name'],
    [
      'customers without a phone by name',
      '/api/customers?sortBy=phone',
      (b) => b.customers!,
      'name',
    ],
    ['projects by title', '/api/projects?sortBy=title', (b) => b.data!, 'title'],
    ['projects by customer', '/api/projects?sortBy=customer', (b) => b.data!, 'title'],
    ['users', '/api/users', (b) => b.users!, 'username'],
    ['workers', '/api/workers', (b) => b.data!, 'displayName'],
  ])('sorts %s', async (_, path, rows, column) => {
    const res = await authGet(token, path);

    expect(res.statusCode).toBe(200);
    const texts = rows(res.json()).map((row) => String(row[column]));
    expect(texts.filter((t) => t.startsWith(MARK)).map((t) => t.slice(MARK.length))).toEqual(
      GERMAN,
    );
  });
});
