/**
 * A field that saves when the user leaves it keeps what they typed: while
 * another user changes the same field (AC-881), and when its save fails
 * (AC-882). It says when it saves and that it did (#1583). What leaving the
 * page does with it: `unsavedInput.test.tsx`.
 *
 * <App /> with the real stores and API client; only `fetch` is stubbed.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useProjectStore } from '@/state/projectStore';
import { useUserStore } from '@/state/userStore';
import { deferred } from '@/test/dialogInFlight';
import { openAs, PROJECTS, reloadAsks, stubServer, USERS } from '@/test/stubbedApp';

const MESSAGE = 'Speichern ging schief.';
const PROJECT = PROJECTS[0]!;
const USER = USERS[0]!;

const PROJECT_FIELD = { path: `/projects/${PROJECT.id}`, record: PROJECT };
const USER_FIELD = { path: '/users', record: USER };
const TITLE = {
  field: 'project-title-edit',
  key: 'title',
  text: 'Neuer Titel',
  sent: 'Neuer Titel',
  theirs: 'Fremder Titel',
  shown: 'Fremder Titel',
  ...PROJECT_FIELD,
};
const FIELDS = [
  TITLE,
  {
    field: 'project-value-edit',
    key: 'estimatedValue',
    text: '1.200,50',
    sent: 1200.5,
    theirs: 99.5,
    shown: '99,5',
    ...PROJECT_FIELD,
  },
  {
    field: 'project-notes-input',
    key: 'notes',
    text: 'Neue Notiz',
    sent: 'Neue Notiz',
    theirs: 'Fremde Notiz',
    shown: 'Fremde Notiz',
    ...PROJECT_FIELD,
  },
  {
    field: 'user-panel-displayname-input',
    key: 'displayName',
    text: 'Neuer Name',
    sent: 'Neuer Name',
    theirs: 'Fremder Name',
    shown: 'Fremder Name',
    ...USER_FIELD,
  },
  {
    field: 'user-email-input',
    key: 'email',
    text: 'neu@firma.de',
    sent: 'neu@firma.de',
    theirs: 'fremd@firma.de',
    shown: 'fremd@firma.de',
    ...USER_FIELD,
  },
];
type Field = (typeof FIELDS)[number];

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const refused = () => json({ code: 'SERVER_ERROR', message: MESSAGE }, 500);

/** Stubs a server that stores what it is sent, unless `fail` is set. */
function stubSaving({ record }: Field, state: { fail?: boolean } = {}) {
  const bodies: Record<string, unknown>[] = [];
  stubServer({
    answers:
      record === USER
        ? {}
        : { '/api/projects': { data: [record] }, [`/api/projects/${record.id}`]: record },
    write: (body) => {
      bodies.push(body);
      return state.fail ? refused() : json({ ...record, ...body });
    },
  });
  return bodies;
}

/** The live refresh, or a reload of the list, brings the value another user stored. */
async function theirsArrives({ record, key }: Field, value: unknown) {
  const changed = { ...record, [key]: value };
  await act(async () => {
    if (record === USER) useUserStore.setState({ users: [changed as typeof USER] });
    else useProjectStore.setState({ projects: [changed as typeof PROJECT] });
  });
}

/** Opens the field and focuses it; `enter` types without leaving it. */
async function open({ path, field }: Field) {
  const router = openAs('owner', path);
  if (path === USER_FIELD.path) {
    await userEvent.click(await screen.findByRole('cell', { name: 'Name aktiv' }));
  }
  const input = await screen.findByTestId<HTMLInputElement>(field);
  act(() => input.focus());
  const enter = (value: string) => fireEvent.change(input, { target: { value } });
  return { input, enter, stored: input.value, router };
}

const hint = (value: string) => `Inzwischen geändert: „${value}“`;
const WILL_SAVE = 'Wird beim Verlassen des Feldes gespeichert';
const SAVED = 'Gespeichert';
const retry = () => screen.getByRole('button', { name: 'Erneut speichern' });
const expectNoMark = () => expect(screen.queryByText('Nicht gespeichert')).not.toBeInTheDocument();

describe('#1583: a field says when it saves, and that it did', () => {
  it.each(FIELDS)('$field: from the first change until the next one', async (row) => {
    stubSaving(row);
    const { input, enter, stored } = await open(row);
    expect(input).not.toHaveAccessibleDescription();

    enter(row.text);
    expect(input).toHaveAccessibleDescription(WILL_SAVE);
    enter(stored);
    expect(input).not.toHaveAccessibleDescription();

    enter(row.text);
    await userEvent.tab();
    await waitFor(() => expect(input).toHaveAccessibleDescription(SAVED));

    enter(`${row.text}1`);
    expect(input).toHaveAccessibleDescription(WILL_SAVE);
  });

  // A line that goes away on leaving moves the button the user is pressing.
  it('keeps the line while the save runs', async () => {
    const answer = deferred<Response>();
    stubServer({ write: () => answer.promise });
    const { input, enter } = await open(TITLE);
    enter(TITLE.text);

    await userEvent.tab();

    expect(input).toHaveAccessibleDescription(WILL_SAVE);
  });

  it("does not call another user's later value saved", async () => {
    stubSaving(TITLE);
    const { input, enter } = await open(TITLE);
    enter(TITLE.text);
    await userEvent.tab();
    await waitFor(() => expect(input).toHaveAccessibleDescription(SAVED));

    await theirsArrives(TITLE, TITLE.theirs);

    expect(input).toHaveValue(TITLE.shown);
    expect(input).not.toHaveAccessibleDescription();
  });

  it.each(FIELDS.filter((f) => ['title', 'displayName'].includes(f.key)))(
    '$field: promises nothing while empty, which is not saved',
    async (row) => {
      stubSaving(row);
      const { input, enter } = await open(row);

      enter(' ');

      expect(input).not.toHaveAccessibleDescription();
    },
  );
});

afterEach(() => {
  useProjectStore.setState({ projects: [], mutationError: null });
  useUserStore.setState({ users: [], error: null });
  vi.unstubAllGlobals();
});

describe("AC-881: another user's change to the field being edited", () => {
  it.each(FIELDS)('$field: keeps the text, shows the change, then saves the text', async (row) => {
    const bodies = stubSaving(row);
    const { input, enter } = await open(row);
    enter(row.text);

    await theirsArrives(row, row.theirs);

    expect(input).toHaveValue(row.text);
    expect(input).toHaveAccessibleDescription(`${hint(row.shown)} ${WILL_SAVE}`);
    expect(bodies).toEqual([]);

    await userEvent.tab();
    await waitFor(() => expect(input).toHaveAccessibleDescription(SAVED));
    expect(bodies).toEqual([{ [row.key]: row.sent }]);
    expect(reloadAsks()).toBe(false);

    enter(`${row.text}1`);
    expect(input).toHaveAccessibleDescription(WILL_SAVE);
  });

  it.each(FIELDS)('$field: text put to their value is not sent', async (row) => {
    const bodies = stubSaving(row);
    const { input, enter } = await open(row);
    enter(row.text);
    await theirsArrives(row, row.theirs);

    enter(row.shown);

    expect(input).not.toHaveAccessibleDescription();
    await userEvent.tab();
    expect(bodies).toEqual([]);
    expect(input).toHaveValue(row.shown);

    enter(row.text);
    expect(input).toHaveAccessibleDescription(WILL_SAVE);
  });

  it('names a value that was removed', async () => {
    const notes = FIELDS.find((f) => f.key === 'notes')!;
    const row = { ...notes, record: { ...PROJECT, notes: 'Alt' } };
    stubSaving(row);
    const { input, enter } = await open(row);
    enter(row.text);

    await theirsArrives(notes, null);

    expect(input).toHaveAccessibleDescription(`Inzwischen geändert: (leer) ${WILL_SAVE}`);
  });

  it.each(FIELDS)('$field: without changed text, their value shows (AC-833)', async (row) => {
    stubSaving(row);
    const { input, enter, stored } = await open(row);
    enter(row.text);
    enter(stored);

    await theirsArrives(row, row.theirs);

    expect(input).toHaveFocus();
    expect(input).toHaveValue(row.shown);
    expect(input).not.toHaveAccessibleDescription();
  });

  it("the user's own save is no such change, also while they type on", async () => {
    const answer = deferred<Response>();
    stubServer({ write: () => answer.promise });
    const { input, enter } = await open(TITLE);
    enter('Neu');
    await userEvent.tab();
    act(() => input.focus());
    enter('Neuer Titel');

    await act(async () => answer.resolve(json({ ...PROJECT, title: 'Neu' })));

    expect(input).toHaveValue('Neuer Titel');
    await waitFor(() => expect(input).toHaveAccessibleDescription(WILL_SAVE));
    expect(reloadAsks()).toBe(true);
  });
});

it('AC-879: the stored number written with a separator is no unsaved input', async () => {
  const value = FIELDS.find((f) => f.key === 'estimatedValue')!;
  const row = { ...value, record: { ...PROJECT, estimatedValue: 12500 } };
  const bodies = stubSaving(row);
  const { enter } = await open(row);

  enter('12.500');

  expect(reloadAsks()).toBe(false);
  await userEvent.tab();
  expect(bodies).toEqual([]);
});

describe('AC-878: a field whose save takes long', () => {
  const SAVING = 'Wird gespeichert…';

  it.each(FIELDS)('$field: says that it saves, after a moment', async (row) => {
    const answer = deferred<Response>();
    stubServer({ write: () => answer.promise });
    const { input, enter } = await open(row);
    enter(row.text);
    await userEvent.tab();
    expect(screen.queryByText(SAVING)).not.toBeInTheDocument();

    await screen.findByText(SAVING);
    expect(input).toHaveAccessibleDescription(SAVING);

    await act(async () => answer.resolve(json({ ...row.record, [row.key]: row.sent })));
    expect(screen.queryByText(SAVING)).not.toBeInTheDocument();
    expect(input).toHaveAccessibleDescription(SAVED);
  });

  it('the value stored before, put back meanwhile, is saved too', async () => {
    const answer = deferred<Response>();
    const bodies: unknown[] = [];
    stubServer({ write: (body) => (bodies.push(body), answer.promise) });
    const { input, enter, stored } = await open(TITLE);
    enter(TITLE.text);
    await userEvent.tab();

    act(() => input.focus());
    enter(stored);
    await userEvent.tab();

    expect(bodies).toEqual([{ title: TITLE.text }, { title: stored }]);
  });

  it('says so instead of the mark while it saves again', async () => {
    const answers = [Promise.resolve(refused()), deferred<Response>().promise];
    stubServer({ write: () => answers.shift()! });
    const { input, enter } = await open(TITLE);
    enter(TITLE.text);
    await userEvent.tab();
    await screen.findByText('Nicht gespeichert');

    await userEvent.click(retry());

    await screen.findByText(SAVING);
    expectNoMark();
    expect(retry()).toHaveFocus();
    expect(input).toHaveAccessibleDescription(SAVING);
  });
});

describe('AC-882: a field whose save fails', () => {
  it.each(FIELDS)('$field: keeps the text, marked, and saves it again on demand', async (row) => {
    const server = { fail: true };
    const bodies = stubSaving(row, server);
    const { input, enter } = await open(row);
    enter(row.text);
    await userEvent.tab();

    await waitFor(() => expect(input).toHaveAccessibleDescription('Nicht gespeichert'));
    expect(screen.getByText(MESSAGE)).toBeInTheDocument();
    expect(input).toHaveValue(row.text);
    expect(reloadAsks()).toBe(true);

    server.fail = false;
    await userEvent.click(retry());

    await waitFor(expectNoMark);
    expect(bodies).toEqual([{ [row.key]: row.sent }, { [row.key]: row.sent }]);
    expect(reloadAsks()).toBe(false);
  });

  it.each(FIELDS)('$field: the stored value again clears the mark', async (row) => {
    const bodies = stubSaving(row, { fail: true });
    const { enter, stored } = await open(row);
    enter(row.text);
    await userEvent.tab();
    await screen.findByText('Nicht gespeichert');

    enter(stored);

    expectNoMark();
    expect(reloadAsks()).toBe(false);
    expect(bodies).toHaveLength(1);

    enter(row.text);
    expectNoMark();
  });

  it.each(FIELDS.filter((f) => ['title', 'displayName'].includes(f.key)))(
    '$field: left empty, it shows the stored value again and sends nothing',
    async (row) => {
      const bodies = stubSaving(row);
      const { input, enter, stored } = await open(row);
      enter(' ');
      await userEvent.tab();

      expect(input).toHaveValue(stored);
      expect(bodies).toEqual([]);
    },
  );

  it('is saved again when edited and left, but not when only left', async () => {
    const server = { fail: true };
    const bodies = stubSaving(TITLE, server);
    const { input, enter } = await open(TITLE);
    enter('Neu');
    await userEvent.tab();
    await screen.findByText('Nicht gespeichert');

    await userEvent.click(input);
    await userEvent.tab();
    expect(bodies).toHaveLength(1);

    server.fail = false;
    enter('Neuer Titel');
    await userEvent.click(input);
    await userEvent.tab();
    await waitFor(expectNoMark);
    expect(bodies).toEqual([{ title: 'Neu' }, { title: 'Neuer Titel' }]);
  });

  // Pressing the button also leaves the field, which saves the edited text.
  it('is saved once when the button is pressed right after an edit', async () => {
    const server = { fail: true };
    const bodies = stubSaving(TITLE, server);
    const { input, enter } = await open(TITLE);
    enter('Neu');
    await userEvent.tab();
    await screen.findByText('Nicht gespeichert');

    server.fail = false;
    act(() => input.focus());
    enter('Neuer Titel');
    await userEvent.click(retry());

    await waitFor(expectNoMark);
    expect(bodies).toEqual([{ title: 'Neu' }, { title: 'Neuer Titel' }]);
  });

  it('is not marked while the user already types on', async () => {
    const answer = deferred<Response>();
    stubServer({ write: () => answer.promise });
    const { input, enter } = await open(TITLE);
    enter('Neu');
    await userEvent.tab();
    act(() => input.focus());
    enter('Neuer Titel');

    await act(async () => answer.resolve(refused()));

    await screen.findByText(MESSAGE);
    expect(input).toHaveValue('Neuer Titel');
    expectNoMark();
  });

  it('a value that is no number is not sent, and stays, marked', async () => {
    const row = FIELDS.find((f) => f.key === 'estimatedValue')!;
    const bodies = stubSaving(row);
    const { input, enter } = await open(row);
    enter('12abc');
    await userEvent.tab();

    await waitFor(() => expect(input).toHaveAccessibleDescription('Nicht gespeichert'));
    expect(input).toHaveValue('12abc');
    expect(screen.getByText('Keine gültige Zahl. Beispiel: 1.250,50')).toBeInTheDocument();
    expect(reloadAsks()).toBe(true);
    expect(bodies).toEqual([]);
  });

  it("another user's change meanwhile leaves the text and shows below it (AC-881)", async () => {
    stubSaving(TITLE, { fail: true });
    const { input, enter } = await open(TITLE);
    enter(TITLE.text);
    await userEvent.tab();
    await screen.findByText('Nicht gespeichert');

    await theirsArrives(TITLE, TITLE.theirs);

    expect(input).toHaveValue(TITLE.text);
    expect(input).toHaveAccessibleDescription(`${hint(TITLE.shown)} Nicht gespeichert`);
  });

  it("another user's change while the save still runs shows once it failed (AC-881)", async () => {
    const answer = deferred<Response>();
    stubServer({ write: () => answer.promise });
    const { input, enter } = await open(TITLE);
    enter(TITLE.text);
    await userEvent.tab();
    await theirsArrives(TITLE, TITLE.theirs);

    await act(async () => answer.resolve(refused()));

    expect(input).toHaveValue(TITLE.text);
    expect(input).toHaveAccessibleDescription(`${hint(TITLE.shown)} Nicht gespeichert`);
  });

  it.each([
    { ...TITLE, there: 'Projekt faellig' },
    ...FIELDS.filter((f) => ['estimatedValue', 'notes'].includes(f.key)).map((f) => ({
      ...f,
      there: '',
    })),
  ])('$field: discarded by going to another project, it does not show there', async (row) => {
    stubServer({ write: refused });
    const { enter, router } = await open(row);
    enter(row.text);
    await userEvent.tab();
    await screen.findByText('Nicht gespeichert');

    await act(async () => void router.navigate('/projects/faellig'));
    await userEvent.click(await screen.findByTestId('confirm-ok'));

    await screen.findByText('P-faellig');
    expect(screen.getByTestId(row.field)).toHaveValue(row.there);
    expectNoMark();
  });
});
