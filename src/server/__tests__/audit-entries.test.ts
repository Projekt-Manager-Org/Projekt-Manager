/**
 * What the audit log records about each kind of change (verification.md
 * §15.23), read as an owner reads it.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import {
  authDelete,
  authGet,
  authPatch,
  authPost,
  authPut,
  expectedVersion,
  failProjectWorkerInsertsFor,
  getApp,
  getDb,
  login,
  startApp,
  stopApp,
} from '../../test/api-helpers.js';
import { binaryInitBody } from '../../test/fixtures/attachmentInit.js';
import { initAttachment, uploadAttachment } from '../../test/fixtures/attachmentUpload.js';
import {
  createProject,
  createRule,
  newProject,
  rule,
  seedUserIds,
  succeeded,
  type SeedUser,
} from '../../test/fixtures/notificationEvents.js';
import { SEED_DEFAULT_PASSWORD, SEED_USERS } from '../../test/seedAssumptions.js';
import type { AuditEntry } from '../../domain/audit.js';
import { insertUnreadMarks } from '../repositories/projectUnread.js';
import { runAttachmentHiddenReaper } from '../services/attachment-hidden-reaper.js';
import { publishSystemEvent } from '../services/notification-publisher.js';

const PASSWORD = 'Korrekt-Pferd-7!';
const HOME = { street: 'Hauptstr. 1', zip: '10115', city: 'Berlin' };
const MOVED = { street: 'Nebenstr. 2', zip: '80331', city: 'München' };
const PROFILE = {
  companyName: 'Maler Berger GmbH',
  address: HOME,
  taxId: '111/222/33333',
  ustId: 'DE123456789',
  iban: 'DE89370400440532013000',
  accentColor: '#f60',
  footerText: 'Vielen Dank.',
  defaultTaxMode: 'standard',
};

type Json = Record<string, unknown>;
const some = (fields: Json = {}) => expect.objectContaining(fields) as unknown as Json;

let owner: string;
let office: string;
let ids: Record<SeedUser, string>;

beforeAll(async () => {
  await startApp();
  owner = await login(SEED_USERS.owner.username, SEED_DEFAULT_PASSWORD);
  office = await login(SEED_USERS.office.username, SEED_DEFAULT_PASSWORD);
  ids = await seedUserIds();
  await saveProfile(PROFILE);
});

afterAll(stopApp);

async function audit(query: string): Promise<{ data: AuditEntry[]; total: number }> {
  return succeeded(await authGet(owner, `/api/audit?${query}`)).json();
}

/** The entries `change` leaves, newest first. */
async function entriesOf(change: () => Promise<unknown>): Promise<AuditEntry[]> {
  const { total } = await audit('limit=1');
  await change();
  const added = (await audit('limit=1')).total - total;
  return added === 0 ? [] : (await audit(`limit=${added}`)).data;
}

async function customer(fields: Json = {}): Promise<string> {
  const res = succeeded(await authPost(owner, '/api/customers', { name: 'Huber GmbH', ...fields }));
  return (res.json() as { id: string }).id;
}

let serial = 0;
async function user(): Promise<{ id: string; username: string }> {
  const username = `lena${(serial += 1)}`;
  const res = succeeded(await authPost(owner, '/api/users', { ...USER, username }));
  return { id: (res.json() as { id: string }).id, username };
}
const USER = {
  displayName: 'Lena Lack',
  roles: ['worker'],
  email: 'lena@example.com',
  password: PASSWORD,
};

// Words no other entry holds.
const MESSAGE = 'Nebeneingang Quarzsand Xylophon';

const LINE = { description: 'Anstrich', quantity: 1, unit: 'm²', unitPrice: 100, taxRate: 19 };

async function draft(projectId: string): Promise<string> {
  const res = succeeded(
    await authPost(owner, '/api/invoices', {
      projectId,
      lines: [LINE],
      performanceDate: '2026-04-10',
    }),
  );
  return (res.json() as { id: string }).id;
}

async function invoice(id: string): Promise<Json> {
  return succeeded(await authGet(owner, `/api/invoices/${id}`)).json();
}

async function issue(id: string): Promise<void> {
  const version = await expectedVersion(owner, `/api/invoices/${id}`);
  succeeded(await authPost(owner, `/api/invoices/${id}/issue`, version));
}

/** A project ready to be invoiced, with a customer a German invoice can name. */
async function invoiceable(): Promise<{ id: string; label: string; customerId: string }> {
  const customerId = await customer({ address: HOME });
  const { label, ...fields } = newProject();
  const res = succeeded(await authPost(owner, '/api/projects', { ...fields, customerId }));
  const { id } = res.json() as { id: string };
  await getDb().execute(sql`UPDATE projects SET status = 'rechnung_faellig' WHERE id = ${id}`);
  return { id, label, customerId };
}

async function saveProfile(body: Json): Promise<void> {
  const version = await expectedVersion(owner, '/api/company-profile');
  succeeded(await authPut(owner, '/api/company-profile', { ...version, ...body }));
}

async function file(projectId: string): Promise<string> {
  const body = binaryInitBody({ fileName: 'plan.pdf' });
  return (await uploadAttachment(owner, projectId, body)).init.attachment.id;
}

interface Expected {
  entityType: AuditEntry['entityType'];
  action: string;
  id: string;
  name: string | null;
  project?: { id: string; label: string };
  before: Json;
  after: Json;
  /** Default: the owner. */
  by?: { user: string } | { system: string };
}

/** A change, and the entries it must leave, newest first. */
interface Change {
  run: () => Promise<unknown>;
  leaves: Expected[] | ((response: Json) => Expected[]);
}

const file_ = { name: 'plan.pdf', entityType: 'attachment' } as const;

const CHANGES: Record<string, () => Promise<Change>> = {
  'project created with a worker': async () => {
    const { label, ...fields } = newProject();
    const customerId = await customer();
    return {
      run: () =>
        authPost(owner, '/api/projects', {
          ...fields,
          customerId,
          assignedWorkerIds: [ids.worker1],
        }),
      leaves: ({ id }) => {
        const project = { id: id as string, label };
        return [
          assignment('create', project),
          {
            entityType: 'project',
            action: 'create',
            id: project.id,
            name: label,
            project,
            before: {},
            after: some(fields),
          },
        ];
      },
    };
  },
  'project changed': async () => {
    const project = await createProject(owner, 'anfrage');
    const url = `/api/projects/${project.id}`;
    const before = { title: 'Dach', siteAddress: HOME, estimatedValue: 1000, notes: 'Leiter' };
    succeeded(await authPatch(owner, url, before));
    const after = { title: 'Keller', siteAddress: MOVED, estimatedValue: 2000, notes: 'Pumpe' };
    const label = project.label.replace('Dach', 'Keller');
    return {
      run: () => authPatch(owner, url, after),
      leaves: [
        ofProject(
          'update',
          { id: project.id, label },
          { ...before, estimatedValue: '1000.00' },
          { ...after, estimatedValue: '2000.00' },
        ),
      ],
    };
  },
  'project dates changed': async () => {
    const project = await createProject(owner, 'geplant');
    const url = `/api/projects/${project.id}/dates`;
    succeeded(
      await authPatch(owner, url, { plannedStart: '2026-05-04', plannedEnd: '2026-05-08' }),
    );
    const dates = (start: string, end: string) => ({
      plannedStart: expect.stringContaining(start) as unknown,
      plannedEnd: expect.stringContaining(end) as unknown,
    });
    return {
      run: () => authPatch(owner, url, { plannedStart: '2026-05-11', plannedEnd: '2026-05-15' }),
      leaves: [
        ofProject(
          'update',
          project,
          dates('2026-05-04', '2026-05-08'),
          dates('2026-05-11', '2026-05-15'),
        ),
      ],
    };
  },
  'project moved forward': async () => {
    const project = await createProject(owner, 'anfrage');
    return {
      run: () =>
        authPost(owner, `/api/projects/${project.id}/transition/forward`, {
          expectedStatus: 'anfrage',
        }),
      leaves: ({ status }) => [
        ofProject('transition:forward', project, some({ status: 'anfrage' }), some({ status })),
      ],
    };
  },
  'project moved backward': async () => {
    const project = await createProject(owner, 'beauftragt');
    return {
      run: () =>
        authPost(owner, `/api/projects/${project.id}/transition/backward`, {
          expectedStatus: 'beauftragt',
        }),
      leaves: ({ status }) => [
        ofProject('transition:backward', project, some({ status: 'beauftragt' }), some({ status })),
      ],
    };
  },
  'project archived': async () => {
    const project = await createProject(owner, 'anfrage');
    return {
      run: () => authDelete(owner, `/api/projects/${project.id}`),
      leaves: [ofProject('archive', project, NAMED, {})],
    };
  },
  'project restored': async () => {
    const project = await createProject(owner, 'anfrage');
    succeeded(await authDelete(owner, `/api/projects/${project.id}`));
    return {
      run: () => authPost(owner, `/api/projects/${project.id}/restore`),
      leaves: [ofProject('restore', project, {}, some())],
    };
  },
  'project purged with its worker, file and draft (AC-862)': async () => {
    const project = await createProject(owner, 'rechnung_faellig', [ids.worker1]);
    await file(project.id);
    await draft(project.id);
    succeeded(await authDelete(owner, `/api/projects/${project.id}`));
    return {
      run: () => authDelete(owner, `/api/projects/${project.id}/purge`),
      leaves: [ofProject('purge', project, NAMED, {})],
    };
  },
  'worker removed': async () => {
    const project = await createProject(owner, 'anfrage', [ids.worker1]);
    return {
      run: () => authPatch(owner, `/api/projects/${project.id}`, { assignedWorkerIds: [] }),
      leaves: [assignment('delete', project)],
    };
  },
  'customer created': async () => customerCreated({}),
  'customer created with the id of the form': async () =>
    customerCreated({ id: crypto.randomUUID() }),
  'customer changed, with a draft that names them': async () => {
    const project = await invoiceable();
    const before = {
      name: 'Alt GmbH',
      phone: '030 1',
      email: 'alt@example.com',
      address: HOME,
      ustId: 'DE111111111',
      notes: 'Klingel defekt',
    };
    const url = `/api/customers/${project.customerId}`;
    const save = async (body: Json) =>
      authPatch(owner, url, { ...(await expectedVersion(owner, url)), ...body });
    succeeded(await save(before));
    const invoiceId = await draft(project.id);
    const after = {
      name: 'Neu GmbH',
      phone: '030 2',
      email: 'neu@example.com',
      address: MOVED,
      ustId: 'DE222222222',
      notes: 'Klingel repariert',
    };
    const recipient = ({ name, address, ustId }: typeof before) => ({ name, address, ustId });
    return {
      run: () => save(after),
      leaves: [
        {
          entityType: 'customer',
          action: 'update',
          id: project.customerId,
          name: 'Neu GmbH',
          before,
          after,
        },
        {
          entityType: 'invoice',
          action: 'update',
          id: invoiceId,
          name: null,
          project,
          before: { recipient: recipient(before) },
          after: { recipient: recipient(after) },
        },
      ],
    };
  },
  'customer deleted with an archived project': async () => {
    const id = await customer();
    const { label, ...fields } = newProject();
    const res = succeeded(await authPost(owner, '/api/projects', { ...fields, customerId: id }));
    const project = { id: (res.json() as { id: string }).id, label };
    succeeded(await authDelete(owner, `/api/projects/${project.id}`));
    return {
      run: () => authDelete(owner, `/api/customers/${id}`),
      leaves: [
        {
          entityType: 'customer',
          action: 'delete',
          id,
          name: 'Huber GmbH',
          before: some({ name: 'Huber GmbH' }),
          after: {},
        },
        ofProject('purge', project, some(fields), {}),
      ],
    };
  },
  'user created': async () => {
    const { password: _secret, ...recorded } = USER;
    return {
      run: () => authPost(owner, '/api/users', { ...USER, username: 'neu' }),
      leaves: ({ id }) => [ofUser('create', id as string, {}, some(recorded))],
    };
  },
  'user changed': async () => {
    const { id } = await user();
    const { password: _secret, ...before } = USER;
    const after = { displayName: 'Lena Neu', roles: ['office'], email: 'neu@example.com' };
    return {
      run: () => authPatch(owner, `/api/users/${id}`, after),
      leaves: [{ ...ofUser('update', id, before, after), name: 'Lena Neu' }],
    };
  },
  'user deactivated': async () => {
    const { id } = await user();
    return {
      run: () => authPost(owner, `/api/users/${id}/deactivate`),
      leaves: [ofUser('deactivate', id, { active: true }, { active: false })],
    };
  },
  'user reactivated': async () => {
    const { id } = await user();
    succeeded(await authPost(owner, `/api/users/${id}/deactivate`));
    return {
      run: () => authPost(owner, `/api/users/${id}/reactivate`),
      leaves: [ofUser('reactivate', id, { active: false }, { active: true })],
    };
  },
  'password reset': async () => {
    const { id } = await user();
    return {
      run: () => authPost(owner, `/api/users/${id}/reset-password`, { newPassword: 'Neu-7-Haus!' }),
      leaves: [ofUser('password-reset', id, {}, {})],
    };
  },
  'own password changed': async () => {
    const { id, username } = await user();
    const session = await login(username, PASSWORD);
    return {
      run: () =>
        authPost(session, '/api/auth/change-password', {
          currentPassword: PASSWORD,
          newPassword: 'Neu-7-Haus!',
        }),
      leaves: [{ ...ofUser('password-change', id, {}, {}), by: { user: USER.displayName } }],
    };
  },
  'user deleted, with their assignments (#1486)': async () => {
    const { id } = await user();
    const worker = { id, displayName: USER.displayName };
    const project = await createProject(owner, 'anfrage', [id, ids.worker1]);
    const archived = await createProject(owner, 'anfrage', [id]);
    succeeded(await authDelete(owner, `/api/projects/${archived.id}`));
    return {
      run: () => authDelete(owner, `/api/users/${id}`),
      leaves: [
        ofUser('delete', id, some({ displayName: USER.displayName }), {}),
        assignment('delete', project, worker),
        assignment('delete', archived, worker),
      ],
    };
  },
  'upload completed': async () => {
    const project = await createProject(owner, 'anfrage');
    let id = '';
    return {
      run: async () => void (id = await file(project.id)),
      leaves: () => [
        {
          ...file_,
          action: 'attachment:add',
          id,
          project,
          before: {},
          after: some({ projectId: project.id }),
        },
      ],
    };
  },
  'message written': async () => {
    const project = await createProject(owner, 'anfrage');
    return {
      run: () => authPost(owner, `/api/projects/${project.id}/messages`, { text: MESSAGE }),
      leaves: ({ id }) => [
        {
          entityType: 'project_message',
          action: 'message:add',
          id: id as string,
          name: null,
          project,
          before: {},
          after: {},
        },
      ],
    };
  },
  'file moved to the Papierkorb': async () => {
    const project = await createProject(owner, 'anfrage');
    const id = await file(project.id);
    return {
      run: () => authDelete(office, `/api/projects/${project.id}/attachments/${id}`),
      leaves: [
        {
          ...file_,
          action: 'attachment:hide',
          id,
          project,
          before: some({ projectId: project.id }),
          after: some(),
          by: { user: SEED_USERS.office.displayName },
        },
      ],
    };
  },
  'file restored': async () => {
    const project = await createProject(owner, 'anfrage');
    const id = await file(project.id);
    const url = `/api/projects/${project.id}/attachments/${id}`;
    succeeded(await authDelete(owner, url));
    return {
      run: () => authPost(owner, `${url}/restore`),
      leaves: [
        { ...file_, action: 'attachment:restore', id, project, before: some(), after: some() },
      ],
    };
  },
  'file removed for good by the system': async () => {
    const reap = () =>
      runAttachmentHiddenReaper({
        db: getDb(),
        logger: getApp().log,
        ttlMinutes: 1,
        now: new Date(Date.now() + 60 * 60 * 1000),
      });
    await reap(); // the files the other cases hid
    const project = await createProject(owner, 'anfrage');
    const id = await file(project.id);
    succeeded(await authDelete(owner, `/api/projects/${project.id}/attachments/${id}`));
    return {
      run: reap,
      leaves: [
        {
          ...file_,
          action: 'attachment:purge',
          id,
          project,
          before: some(),
          after: {},
          by: { system: 'hidden-reaper' },
        },
      ],
    };
  },
  'draft created': async () => {
    const project = await invoiceable();
    let id = '';
    return {
      run: async () => void (id = await draft(project.id)),
      leaves: () => [ofInvoice('create', id, null, project, {}, some({ lines: [some(LINE)] }))],
    };
  },
  'draft changed': async () => {
    const project = await invoiceable();
    const id = await draft(project.id);
    const old = await invoice(id);
    const lines = [{ ...LINE, description: 'Grundierung', taxRate: 0 }];
    const recipient = { name: 'Neu GmbH', address: MOVED, ustId: 'DE222222222' };
    const url = `/api/invoices/${id}`;
    return {
      run: async () =>
        authPatch(owner, url, {
          ...(await expectedVersion(owner, url)),
          taxMode: 'reverse_charge',
          lines,
          recipient,
          performanceDate: '2026-04-20',
        }),
      leaves: [
        ofInvoice(
          'update',
          id,
          null,
          project,
          {
            taxMode: 'standard',
            lines: old.lines,
            totals: old.totals,
            recipient: old.recipient,
            performanceDate: expect.stringContaining('2026-04-10'),
          },
          {
            taxMode: 'reverse_charge',
            lines: [some(lines[0])],
            totals: some(),
            recipient,
            performanceDate: expect.stringContaining('2026-04-20'),
          },
        ),
      ],
    };
  },
  'draft deleted': async () => {
    const project = await invoiceable();
    const id = await draft(project.id);
    const { expectedVersion: version } = await expectedVersion(owner, `/api/invoices/${id}`);
    return {
      run: () => authDelete(owner, `/api/invoices/${id}?expectedVersion=${version}`),
      leaves: [ofInvoice('invoice:delete', id, null, project, some({ status: 'draft' }), {})],
    };
  },
  'invoice issued': async () => {
    const project = await invoiceable();
    const id = await draft(project.id);
    let number = '';
    return {
      run: async () => {
        await issue(id);
        number = (await invoice(id)).number as string;
      },
      leaves: () => [
        ofInvoice(
          'invoice:issue',
          id,
          number,
          project,
          some({ status: 'draft' }),
          some({ status: 'issued', number }),
        ),
        ofProject(
          'transition:forward',
          project,
          some({ status: 'rechnung_faellig' }),
          some({ status: 'abgerechnet' }),
        ),
      ],
    };
  },
  'invoice cancelled': async () => {
    const project = await invoiceable();
    const id = await draft(project.id);
    await issue(id);
    const { number } = (await invoice(id)) as { number: string };
    return {
      run: () => authPost(owner, `/api/invoices/${id}/cancel`, { reason: 'Falsche Menge' }),
      leaves: ({ storno }) => {
        const cancellation = storno as { id: string; number: string };
        return [
          ofInvoice(
            'invoice:issue',
            cancellation.id,
            cancellation.number,
            project,
            {},
            some({ cancellationOf: id }),
          ),
          ofInvoice(
            'invoice:cancel',
            id,
            number,
            project,
            { status: 'issued' },
            { status: 'cancelled' },
          ),
        ];
      },
    };
  },
  'company profile changed': async () => {
    const after = {
      companyName: 'Maler Berger & Sohn GmbH',
      address: MOVED,
      taxId: '444/555/66666',
      ustId: 'DE987654321',
      iban: 'DE02120300000000202051',
      accentColor: '#06f',
      footerText: 'Bis bald.',
      defaultTaxMode: 'reverse_charge',
    };
    const { id } = succeeded(await authGet(owner, '/api/company-profile')).json() as Json;
    return {
      run: () => saveProfile(after),
      leaves: [
        {
          entityType: 'company_profile',
          action: 'update',
          id: (id ?? expect.any(String)) as string,
          name: after.companyName,
          before: PROFILE,
          after,
        },
      ],
    };
  },
};

/** What names the project in its archive and purge entries. */
const NAMED = some({ number: expect.any(String) as unknown, title: 'Dach' });

function customerCreated(id: { id?: string }): Change {
  const fields = { name: 'Neu GmbH', phone: '030 1' };
  return {
    run: () => authPost(owner, '/api/customers', { ...id, ...fields }),
    leaves: (created) => [
      {
        entityType: 'customer',
        action: 'create',
        id: created.id as string,
        name: fields.name,
        before: {},
        after: some(fields),
      },
    ],
  };
}

function ofProject(
  action: string,
  project: { id: string; label: string },
  before: Json,
  after: Json,
): Expected {
  return {
    entityType: 'project',
    action,
    id: project.id,
    name: project.label,
    project,
    before,
    after,
  };
}

function assignment(
  action: 'create' | 'delete',
  project: { id: string; label: string },
  worker: { id: string; displayName: string } = {
    id: ids.worker1,
    displayName: SEED_USERS.worker1.displayName,
  },
): Expected {
  const { id: userId, displayName } = worker;
  const recorded = { projectId: project.id, userId, displayName };
  return {
    entityType: 'project_worker',
    action,
    id: project.id,
    name: displayName,
    project,
    before: action === 'delete' ? recorded : {},
    after: action === 'create' ? recorded : {},
  };
}

function ofUser(action: string, id: string, before: Json, after: Json): Expected {
  return { entityType: 'user', action, id, name: USER.displayName, before, after };
}

function ofInvoice(
  action: string,
  id: string,
  name: string | null,
  project: { id: string; label: string },
  before: Json,
  after: Json,
): Expected {
  return { entityType: 'invoice', action, id, name, project, before, after };
}

const text = (e: { entityType: string; action: string; project: string | null }) =>
  `${e.entityType} ${e.action} ${e.project}`;
const byText = (a: Parameters<typeof text>[0], b: typeof a) => text(a).localeCompare(text(b));

describe('AC-623, AC-624, AC-630, AC-631: one entry per change, with who, what, before and after', () => {
  it.each(Object.keys(CHANGES))('%s', async (name) => {
    const { run, leaves } = await CHANGES[name]!();
    let response: Json = {};
    const entries = await entriesOf(async () => {
      const res = (await run()) as Parameters<typeof succeeded>[0] | undefined;
      if (res && 'statusCode' in res) response = succeeded(res).body ? res.json() : {};
    });

    const expected = typeof leaves === 'function' ? leaves(response) : leaves;
    expect(
      entries
        .map((e) => ({
          entityType: e.entityType,
          action: e.action,
          id: e.entityId,
          name: e.entityLabel,
          project: e.ancestorEntityLabel,
          by: e.actorKind === 'system' ? { system: e.actorReason } : { user: e.actorDisplayName },
          ...(e.payload as { before: Json; after: Json }),
        }))
        .sort(byText),
    ).toEqual(
      expected
        .map((e) => ({
          by: { user: SEED_USERS.owner.displayName },
          ...e,
          project: e.project?.label ?? null,
        }))
        .sort(byText),
    );
    // AC-630: no password in any form.
    expect(JSON.stringify(entries)).not.toMatch(/\$2[aby]\$|Pferd|Haus!/);

    for (const { project } of expected) {
      if (!project) continue;
      const feed = await audit(`ancestorType=project&ancestorId=${project.id}&limit=100`);
      const own = entries.filter((e) => e.ancestorEntityLabel === project.label);
      expect(feed.data.map((e) => e.id)).toEqual(expect.arrayContaining(own.map((e) => e.id)));
    }
  });

  it('AC-905: no part of the text of a message is in the audit log', async () => {
    const { run } = await CHANGES['message written']!();
    succeeded((await run()) as Parameters<typeof succeeded>[0]);
    const hits = await getDb().execute(
      sql`SELECT a.* FROM audit_log a WHERE a::text ~* 'nebeneingang|quarz|xylophon'`,
    );
    expect(hits.rows).toEqual([]);
  });

  it('a change that fails part-way leaves no entry', async () => {
    const { label: _label, ...fields } = newProject();
    const customerId = await customer();
    const assignedWorkerIds = [ids.worker1];
    const stop = await failProjectWorkerInsertsFor(ids.worker1);
    try {
      const entries = await entriesOf(async () => {
        const body = { ...fields, customerId, assignedWorkerIds };
        expect((await authPost(owner, '/api/projects', body)).statusCode).toBe(500);
      });
      expect(entries).toEqual([]);
    } finally {
      await stop();
    }
  });

  it('a refused change leaves no entry', async () => {
    const { username } = await user();
    const entries = await entriesOf(async () => {
      const res = await authPost(owner, '/api/users', { ...USER, username });
      expect(res.statusCode).toBe(409);
    });
    expect(entries).toEqual([]);
  });
});

describe('AC-862: what the log leaves out', () => {
  it.each<[string, () => Promise<() => Promise<unknown>>]>([
    [
      'signing in and out',
      async () => async () => {
        const session = await login(SEED_USERS.office.username, SEED_DEFAULT_PASSWORD);
        succeeded(await authPost(session, '/api/auth/logout'));
      },
    ],
    [
      'the own theme',
      async () => async () =>
        succeeded(await authPatch(owner, '/api/auth/me', { themePreference: 'dark' })),
    ],
    [
      'the own push mute',
      async () => async () =>
        succeeded(await authPatch(owner, '/api/auth/me', { pushMuted: true })),
    ],
    [
      'an unread mark set and ended',
      async () => {
        const { id } = await createProject(owner, 'anfrage');
        return async () => {
          await insertUnreadMarks(getDb(), id, [ids.owner]);
          succeeded(await authDelete(owner, `/api/projects/${id}/unread`));
        };
      },
    ],
    [
      'a notification rule created, changed and deleted',
      async () => async () => {
        const body = rule('project.archived', { roles: ['owner'] });
        const url = `/api/notification-rules/${await createRule(owner, body)}`;
        succeeded(await authPatch(owner, url, { ...body, enabled: false }));
        succeeded(await authDelete(owner, url));
      },
    ],
    [
      'an upload that never completes',
      async () => {
        const { id } = await createProject(owner, 'anfrage');
        return () => initAttachment(owner, id, binaryInitBody());
      },
    ],
    [
      'system events',
      async () => async () => {
        await publishSystemEvent({ eventClass: 'backup.failed', payload: { reason: 'stale' } });
        await publishSystemEvent({
          eventClass: 'disk.threshold_reached',
          payload: { usagePercent: 91 },
        });
      },
    ],
  ])('%s', async (_what, prepare) => {
    expect(await entriesOf(await prepare())).toEqual([]);
  });
});

it('AC-188, AC-641: entries keep the names they were recorded with', async () => {
  const { id: userId } = await user();
  const project = await invoiceable();
  await draft(project.id);
  const recorded = async () => {
    const own = await Promise.all([
      audit(`entityId=${userId}`),
      audit(`entityId=${project.customerId}`),
      audit(`ancestorType=project&ancestorId=${project.id}`),
    ]);
    return own.flatMap(({ data }) =>
      data.map((e) => [e.id, e.entityLabel, e.ancestorEntityLabel] as const),
    );
  };
  const before = await recorded();
  expect(before.map(([, name, inProject]) => [name, inProject])).toEqual([
    [USER.displayName, null],
    ['Huber GmbH', null],
    [null, project.label],
    [project.label, project.label],
  ]);

  const customerUrl = `/api/customers/${project.customerId}`;
  const version = await expectedVersion(owner, customerUrl);
  succeeded(await authPatch(owner, customerUrl, { ...version, name: 'Umbenannt GmbH' }));
  succeeded(await authPatch(owner, `/api/projects/${project.id}`, { title: 'Umbenannt' }));
  succeeded(await authPatch(owner, `/api/users/${userId}`, { displayName: 'Umbenannt' }));
  expect(await recorded()).toEqual(expect.arrayContaining(before));

  succeeded(await authDelete(owner, `/api/users/${userId}`));
  succeeded(await authDelete(owner, `/api/projects/${project.id}`));
  succeeded(await authDelete(owner, `/api/projects/${project.id}/purge`));
  succeeded(await authDelete(owner, customerUrl));
  expect(await recorded()).toEqual(expect.arrayContaining(before));
});
