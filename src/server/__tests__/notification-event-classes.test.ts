/**
 * One event per change, and what its push says and opens
 * (verification.md §15.24, data-model.md §5.11).
 *
 * Every class has a rule for the owner, who has a device, and — a project
 * class — for the assigned workers. Office makes the changes.
 */

import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';

import {
  startApp,
  stopApp,
  login,
  authPost,
  authPatch,
  authDelete,
  createTestUserSession,
} from '../../test/api-helpers.js';
import { binaryInitBody } from '../../test/fixtures/attachmentInit.js';
import { initAttachment, uploadAttachment } from '../../test/fixtures/attachmentUpload.js';
import {
  anyCustomerId,
  clearRules,
  createProject,
  createRule,
  eventsOf,
  newProject,
  recordPushes,
  registerDevice,
  rule,
  seedUserIds,
  succeeded,
  type SeedUser,
  type SentPush,
} from '../../test/fixtures/notificationEvents.js';
import { SEED_DEFAULT_PASSWORD, SEED_USERS } from '../../test/seedAssumptions.js';
import {
  NOTIFICATION_EVENT_CLASSES,
  PROJECT_SCOPED_EVENT_CLASSES,
  type NotificationEventClass,
} from '../../config/notificationEvents.js';
import { pathFromView } from '../../config/routes.js';
import type { WorkflowState } from '../../config/stateConfig.js';
import { publishSystemEvent } from '../services/notification-publisher.js';

let ownerToken: string;
let officeToken: string;
let ids: Record<SeedUser, string>;
let pushes: SentPush[];
const classOfRule = new Map<string, NotificationEventClass>();
/** Where the moves below lead; the rules for a move are for that status only. */
const TARGET_STATUS: Partial<Record<NotificationEventClass, WorkflowState>> = {
  'project.transition_forward': 'geplant',
  'project.transition_backward': 'angebot',
};

beforeAll(async () => {
  await startApp();
  ownerToken = await login(SEED_USERS.owner.username, SEED_DEFAULT_PASSWORD);
  officeToken = await login(SEED_USERS.office.username, SEED_DEFAULT_PASSWORD);
  ids = await seedUserIds();
  await registerDevice(ownerToken);
  await clearRules();
  for (const eventClass of NOTIFICATION_EVENT_CLASSES) {
    const includeAssignedWorkers = PROJECT_SCOPED_EVENT_CLASSES.has(eventClass);
    const body = rule(eventClass, {
      stateFilter: TARGET_STATUS[eventClass],
      userIds: [ids.owner],
      includeAssignedWorkers,
    });
    classOfRule.set(await createRule(ownerToken, body), eventClass);
  }
});

beforeEach(() => {
  pushes = recordPushes();
});

afterAll(stopApp);

/** The events `change` fires: their class and who they are for, a user without a seed name by id. */
async function fired(change: () => Promise<unknown>) {
  const events = await eventsOf(change);
  const nameOf = (userId: string) =>
    Object.entries(ids).find(([, id]) => id === userId)?.[0] ?? userId;
  return events.map(({ ruleMatches, recipients }) => ({
    classes: ruleMatches.map((id) => classOfRule.get(id)),
    recipients: recipients.map(nameOf).sort(),
  }));
}

/** What the owner's device was pushed. */
const shown = () => pushes.map(({ payload: { title, body, url } }) => ({ title, body, url }));

const path = (id: string) => `/api/projects/${id}`;
const assign = async (id: string, ...workers: SeedUser[]) =>
  succeeded(
    await authPatch(officeToken, path(id), { assignedWorkerIds: workers.map((w) => ids[w]) }),
  );
const moveTo = (direction: 'forward' | 'backward') => async (id: string) =>
  succeeded(
    await authPost(officeToken, `${path(id)}/transition/${direction}`, {
      expectedStatus: 'beauftragt',
    }),
  );

describe('AC-192, AC-643, AC-648, AC-649, AC-652: a change of a project in Beauftragt with worker1 assigned', () => {
  it.each<{
    change: string;
    make: (id: string) => Promise<unknown>;
    eventClass: NotificationEventClass;
    title: string;
    body: (label: string) => string;
    recipients: SeedUser[];
  }>([
    {
      change: 'a forward move',
      make: moveTo('forward'),
      eventClass: 'project.transition_forward',
      title: 'Projekt-Statuswechsel vorwärts',
      body: (label) => `${label} → Geplant`,
      recipients: ['owner', 'worker1'],
    },
    {
      change: 'a backward move',
      make: moveTo('backward'),
      eventClass: 'project.transition_backward',
      title: 'Projekt-Statuswechsel zurück',
      body: (label) => `${label} → Angebot`,
      recipients: ['owner', 'worker1'],
    },
    {
      change: 'archiving',
      make: async (id) => succeeded(await authDelete(officeToken, path(id))),
      eventClass: 'project.archived',
      title: 'Projekt archiviert',
      body: (label) => label,
      recipients: ['owner', 'worker1'],
    },
    {
      change: 'assigning another worker',
      make: (id) => assign(id, 'worker1', 'worker2'),
      eventClass: 'project.assignment_changed',
      title: 'Mitarbeiter-Zuweisung geändert',
      body: (label) => label,
      recipients: ['owner', 'worker1', 'worker2'],
    },
    {
      change: 'swapping the worker for another',
      make: (id) => assign(id, 'worker2'),
      eventClass: 'project.assignment_changed',
      title: 'Mitarbeiter-Zuweisung geändert',
      body: (label) => label,
      recipients: ['owner', 'worker2'],
    },
    {
      change: 'removing the worker',
      make: (id) => assign(id),
      eventClass: 'project.assignment_changed',
      title: 'Mitarbeiter-Zuweisung geändert',
      body: (label) => label,
      recipients: ['owner'],
    },
    {
      change: 'a completed upload',
      make: (id) => uploadAttachment(officeToken, id, binaryInitBody()),
      eventClass: 'project.attachment_added',
      title: 'Datei hinzugefügt',
      body: (label) => `Neue Datei in ${label}`,
      recipients: ['owner', 'worker1'],
    },
    {
      change: 'a message',
      make: async (id) =>
        succeeded(await authPost(officeToken, `${path(id)}/messages`, { text: 'Gerüst steht.' })),
      eventClass: 'project.message_added',
      title: 'Nachricht hinzugefügt',
      body: (label) => `Neue Nachricht in ${label}`,
      recipients: ['owner', 'worker1'],
    },
  ])('$change fires one event', async ({ make, eventClass, title, body, recipients }) => {
    const { id, label } = await createProject(ownerToken, 'beauftragt', [ids.worker1]);

    expect(await fired(() => make(id))).toEqual([{ classes: [eventClass], recipients }]);
    expect(shown()).toEqual([{ title, body: body(label), url: `/projects/${id}` }]);
  });

  it('a save that also renames the project fires one event, with the new title', async () => {
    const { id, label } = await createProject(ownerToken, 'beauftragt', [ids.worker1]);

    const events = await fired(async () =>
      succeeded(
        await authPatch(officeToken, path(id), {
          title: 'Keller',
          assignedWorkerIds: [ids.worker2],
        }),
      ),
    );

    expect(events).toEqual([
      { classes: ['project.assignment_changed'], recipients: ['owner', 'worker2'] },
    ]);
    expect(shown().map(({ body }) => body)).toEqual([label.replace('Dach', 'Keller')]);
  });

  it('a new project with workers fires one event', async () => {
    const { label, ...fields } = newProject();
    const customerId = await anyCustomerId();
    let id!: string;

    const events = await fired(async () => {
      const res = await authPost(officeToken, '/api/projects', {
        ...fields,
        customerId,
        assignedWorkerIds: [ids.worker1, ids.worker2],
      });
      id = (succeeded(res).json() as { id: string }).id;
    });

    expect(events).toEqual([
      { classes: ['project.assignment_changed'], recipients: ['owner', 'worker1', 'worker2'] },
    ]);
    expect(shown()).toEqual([
      { title: 'Mitarbeiter-Zuweisung geändert', body: label, url: `/projects/${id}` },
    ]);
  });
});

it('AC-643, #1486: deleting a user fires one event for each project they leave, but none for an archived one', async () => {
  const { userId } = await createTestUserSession({ roles: ['worker'] });
  await createProject(ownerToken, 'beauftragt', [userId, ids.worker1]);
  await createProject(ownerToken, 'beauftragt', [userId, ids.worker2]);
  const archived = await createProject(ownerToken, 'beauftragt', [userId, ids.worker1]);
  succeeded(await authDelete(ownerToken, path(archived.id)));

  const events = await fired(async () =>
    succeeded(await authDelete(ownerToken, `/api/users/${userId}`)),
  );

  const classes = ['project.assignment_changed'];
  expect(events).toHaveLength(2);
  expect(events).toEqual(
    expect.arrayContaining([
      { classes, recipients: ['owner', 'worker1'] },
      { classes, recipients: ['owner', 'worker2'] },
    ]),
  );
});

describe('AC-643: nothing fires without the change', () => {
  it.each<[string, (id: string) => Promise<unknown>]>([
    [
      'a refused move',
      async (id) => {
        const res = await authPost(officeToken, `${path(id)}/transition/forward`, {
          expectedStatus: 'geplant',
        });
        expect(res.statusCode).toBe(409);
      },
    ],
    ['a new project without workers', () => createProject(officeToken, 'beauftragt')],
    ['a save that keeps the workers', (id) => assign(id, 'worker1')],
    [
      'a save that only renames',
      async (id) => succeeded(await authPatch(officeToken, path(id), { title: 'Keller' })),
    ],
    [
      'a refused message',
      async (id) => {
        const res = await authPost(officeToken, `${path(id)}/messages`, { text: ' ' });
        expect(res.statusCode).toBe(422);
      },
    ],
    ['an upload that is not completed', (id) => initAttachment(officeToken, id, binaryInitBody())],
  ])('%s', async (_, make) => {
    const { id } = await createProject(ownerToken, 'beauftragt', [ids.worker1]);

    expect(await fired(() => make(id))).toEqual([]);
  });

  it('hiding a file and restoring it', async () => {
    const { id } = await createProject(ownerToken, 'beauftragt');
    const { init } = await uploadAttachment(officeToken, id, binaryInitBody());
    const file = `${path(id)}/attachments/${init.attachment.id}`;

    const events = await fired(async () => {
      succeeded(await authDelete(officeToken, file));
      succeeded(await authPost(officeToken, `${file}/restore`, {}));
    });

    expect(events).toEqual([]);
  });
});

describe('AC-648, AC-652: a system event', () => {
  it('AC-650: a backup warning gives its reason and opens the board', async () => {
    await publishSystemEvent({ eventClass: 'backup.failed', payload: { reason: 'mirror-failed' } });

    expect(shown()).toEqual([
      {
        title: 'Backup-Warnung',
        body: 'Backup: Statuskopie fehlgeschlagen',
        url: pathFromView('kanban'),
      },
    ]);
  });

  it('AC-651: a storage warning gives the fill percentage and opens Daten', async () => {
    await publishSystemEvent({ eventClass: 'disk.threshold_reached', payload: { percent: 85 } });

    expect(shown()).toEqual([
      {
        title: 'Speichergrenze erreicht',
        body: 'Speicher zu 85% belegt.',
        url: pathFromView('daten'),
      },
    ]);
  });
});
