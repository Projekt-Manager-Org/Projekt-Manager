/**
 * Fixtures for the notification tests (verification.md §15.24): rules,
 * projects and devices, and what the publisher did with the events a change
 * fired. Use them after `startApp()`.
 */

import type { LightMyRequestResponse } from 'fastify';
import { customers, notificationRule, users } from '../../server/db/schema.js';
import {
  onEventDispatched,
  registerNotificationPublisher,
  whenPushesSent,
  type DispatchObservation,
} from '../../server/services/notification-publisher.js';
import type {
  PushDispatcher,
  PushPayload,
  PushSubscriptionTarget,
} from '../../server/services/PushDispatcher.js';
import type { WorkflowState } from '../../config/stateConfig.js';
import type {
  NotificationRecipientSpec,
  NotificationRuleInput,
} from '../../domain/notifications.js';
import { authPost, getDb, seedProjectStatus } from '../api-helpers.js';
import { SEED_USERS } from '../seedAssumptions.js';

/** `res`, checked: a fixture step that fails must not look like the result under test. */
export function succeeded(res: LightMyRequestResponse): LightMyRequestResponse {
  if (res.statusCode >= 300) throw new Error(`answered ${res.statusCode}: ${res.body}`);
  return res;
}

export type SeedUser = keyof typeof SEED_USERS;

/** The id of each seed user. */
export async function seedUserIds(): Promise<Record<SeedUser, string>> {
  const rows = await getDb().select({ id: users.id, username: users.username }).from(users);
  const entries = Object.entries(SEED_USERS).map(([key, { username }]) => [
    key,
    rows.find((row) => row.username === username)!.id,
  ]);
  return Object.fromEntries(entries) as Record<SeedUser, string>;
}

/** A rule as the form sends it; without overrides, it notifies nobody. */
export function rule(
  eventClass: NotificationRuleInput['eventClass'],
  {
    stateFilter = null,
    enabled = true,
    ...recipients
  }: Partial<
    Omit<NotificationRuleInput, 'eventClass' | 'recipientSpec'> & NotificationRecipientSpec
  >,
): NotificationRuleInput {
  return {
    eventClass,
    stateFilter,
    recipientSpec: { roles: [], includeAssignedWorkers: false, userIds: [], ...recipients },
    enabled,
  };
}

export async function clearRules(): Promise<void> {
  await getDb().delete(notificationRule);
}

/** Stores a rule and returns its id. */
export async function createRule(token: string, body: NotificationRuleInput): Promise<string> {
  const res = succeeded(await authPost(token, '/api/notification-rules', { ...body }));
  return (res.json() as { id: string }).id;
}

let serial = 0;
/** Unique within the test file, whose database is its own. */
function unique(prefix: string): string {
  serial += 1;
  return `${prefix}-${serial}`;
}

/** Number and title of a project not created yet, and the name a push gives it. */
export function newProject(): { number: string; title: string; label: string } {
  const number = unique('N');
  return { number, title: 'Dach', label: `${number} Dach` };
}

export async function createProject(
  token: string,
  status: WorkflowState,
  assignedWorkerIds: string[] = [],
): Promise<{ id: string; label: string }> {
  const { label, ...fields } = newProject();
  const res = succeeded(
    await authPost(token, '/api/projects', {
      ...fields,
      customerId: await anyCustomerId(),
      assignedWorkerIds,
    }),
  );
  const { id } = res.json() as { id: string };
  await seedProjectStatus(id, status);
  return { id, label };
}

export async function anyCustomerId(): Promise<string> {
  const [row] = await getDb().select({ id: customers.id }).from(customers).limit(1);
  return row!.id;
}

/** Registers a device with its own keys for the caller; returns its address. */
export async function registerDevice(token: string, label = 'device'): Promise<string> {
  const name = unique(label);
  const endpoint = `https://push.test.example/${name}`;
  succeeded(
    await authPost(token, '/api/push-subscriptions', {
      endpoint,
      keys: { p256dh: `p256dh-${name}`, auth: `auth-${name}` },
    }),
  );
  return endpoint;
}

export interface SentPush {
  device: PushSubscriptionTarget;
  payload: PushPayload;
}

/** Replaces the app's push transport by one that keeps each push, in order. */
export function recordPushes(send: PushDispatcher['send'] = async () => ({ status: 'ok' })) {
  const pushes: SentPush[] = [];
  registerNotificationPublisher({
    db: getDb(),
    dispatcher: {
      send: (device, payload) => {
        pushes.push({ device, payload });
        return send(device, payload);
      },
    },
  });
  return pushes;
}

/** The events `change` fires, once their pushes are sent. */
export async function eventsOf(change: () => Promise<unknown>): Promise<DispatchObservation[]> {
  const events: DispatchObservation[] = [];
  const unsubscribe = onEventDispatched((event) => void events.push(event));
  try {
    await change();
    await whenPushesSent();
  } finally {
    unsubscribe();
  }
  return events;
}
