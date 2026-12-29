/**
 * Leaving with unsaved input, apart from what every dialog shares
 * (`dialogs.test.tsx`): the company data, sign-out, a running save, archiving a
 * project (AC-877), and fields that save when left (AC-878, AC-882).
 *
 * <App /> with the real stores and API client; only `fetch` is stubbed. What
 * the browser does on Back and reload: `e2e/unsaved-input.spec.ts`.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { STRINGS } from '@/config/strings';
import { useAuthStore } from '@/state/authStore';
import { useCompanyProfileStore } from '@/state/companyProfileStore';
import { useConfirmStore } from '@/state/confirmStore';
import { useProjectStore } from '@/state/projectStore';
import { useUIStore } from '@/state/uiStore';
import { deferred } from '@/test/dialogInFlight';
import {
  CUSTOMER,
  DRAFT,
  ISSUED,
  openAs,
  PROFILE,
  PROJECTS,
  reloadAsks,
  stubServer,
  USERS,
} from '@/test/stubbedApp';

const LOGOUT = 'POST /api/auth/logout';
const MESSAGE = 'Speichern ging schief.';

const click = async (testId: string) => userEvent.click(await screen.findByTestId(testId));
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const refused = () => json({ code: 'SERVER_ERROR', message: MESSAGE }, 500);
const stale = () => json({ code: 'VERSION_CONFLICT', message: MESSAGE }, 409);
const question = () => screen.findByText(STRINGS.ui.discardInputConfirm);
const noQuestion = () =>
  expect(screen.queryByText(STRINGS.ui.discardInputConfirm)).not.toBeInTheDocument();
/** The question while a save has no answer (ui/index.md §8.1.2). */
const unconfirmedSave = () =>
  screen.findByText(
    'Das Speichern ist noch nicht bestätigt. Trotzdem verlassen? Was nicht gespeichert wurde, geht verloren.',
  );
const pass = (seconds: number) =>
  act(async () => void (await vi.advanceTimersByTimeAsync(seconds * 1000)));
const signOut = async () => {
  await click('user-menu-trigger');
  await click('logout-button');
};

type Router = ReturnType<typeof openAs>;
const pathOf = (router: Router) => router.state.location.pathname;
const goBack = (router: Router) => act(async () => void router.navigate(-1));

afterEach(() => {
  if (useConfirmStore.getState().isOpen) useConfirmStore.getState().resolve(false);
  useCompanyProfileStore.setState({ data: null, saveError: null });
  useProjectStore.setState(useProjectStore.getInitialState(), true);
  useUIStore.setState({ selectedProjectId: null });
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('AC-877: unsaved company data', () => {
  // The form needs a VAT ID to be saved.
  const answers = { '/api/company-profile': { ...PROFILE, ustId: 'DE123456789' } };

  async function openProfile(before: string[] = []) {
    const router = openAs('owner', '/rechnungen', before);
    const name = await screen.findByTestId('company-profile-companyName-input');
    return { router, name };
  }

  it.each([
    { how: 'going back', leave: goBack },
    { how: 'switching the view', leave: () => click('view-toggle-kanban') },
  ])('$how asks', async ({ leave }) => {
    stubServer();
    const { router, name } = await openProfile(['/kanban']);
    await userEvent.type(name, ' neu');

    await leave(router);
    await question();
    await click('confirm-cancel');
    expect(pathOf(router)).toBe('/rechnungen');
    expect(useUIStore.getState().activeView).toBe('rechnungen');
    expect(name).toHaveValue('Muster GmbH neu');

    await leave(router);
    await question();
    await click('confirm-ok');
    await waitFor(() => expect(name).not.toBeInTheDocument());
    expect(pathOf(router)).toBe('/kanban');
    // The store follows the address one render later.
    await waitFor(() => expect(useUIStore.getState().activeView).toBe('kanban'));
  });

  it('signing out asks', async () => {
    const changes = stubServer();
    const { name } = await openProfile();
    await userEvent.type(name, ' neu');

    await signOut();
    await question();
    await click('confirm-cancel');
    expect(changes).toEqual([]);
    expect(name).toHaveValue('Muster GmbH neu');

    await signOut();
    await question();
    await click('confirm-ok');
    await waitFor(() => expect(changes).toEqual([LOGOUT]));
  });

  it('every field counts, until it is put back to its original value', async () => {
    stubServer();
    await openProfile();
    const fields = screen
      .getByTestId('company-profile-form')
      .querySelectorAll<HTMLInputElement | HTMLSelectElement>('input, select');

    for (const field of fields) {
      const { value } = field;
      const other = field instanceof HTMLSelectElement ? 'reverse_charge' : `${value}7`;
      fireEvent.change(field, { target: { value: other } });
      expect(field).not.toHaveValue(value);
      expect(reloadAsks()).toBe(true);
      fireEvent.change(field, { target: { value } });
      expect(reloadAsks()).toBe(false);
    }
  });

  it('a filter of the list keeps the form and asks nothing', async () => {
    stubServer();
    const { router, name } = await openProfile();
    await userEvent.type(name, ' neu');

    await act(async () => void router.navigate('/rechnungen?status=draft'));

    noQuestion();
    expect(router.state.location.search).toBe('?status=draft');
    expect(name).toHaveValue('Muster GmbH neu');
  });

  it('a running save is waited for, and nothing is asked once it succeeds', async () => {
    const answer = deferred<Response>();
    const changes = stubServer({ answers, write: () => answer.promise });
    const { router, name } = await openProfile(['/kanban']);
    await userEvent.type(name, ' neu');
    await click('company-profile-save');

    await goBack(router);
    noQuestion();
    expect(pathOf(router)).toBe('/rechnungen');
    await act(async () =>
      answer.resolve(json({ ...PROFILE, companyName: 'Muster GmbH neu', version: 2 })),
    );

    await waitFor(() => expect(pathOf(router)).toBe('/kanban'));
    noQuestion();
    expect(changes).toEqual(['PUT /api/company-profile']);
  });

  it('a running save is waited for, and the question comes if it fails', async () => {
    const answer = deferred<Response>();
    stubServer({ answers, write: () => answer.promise });
    const { router, name } = await openProfile(['/kanban']);
    await userEvent.type(name, ' neu');
    await click('company-profile-save');

    await goBack(router);
    noQuestion();
    await act(async () => answer.resolve(refused()));

    await question();
    expect(pathOf(router)).toBe('/rechnungen');
    expect(name).toHaveValue('Muster GmbH neu');
  });

  it('a save without an answer is waited for until it has run for 10 seconds (#1529)', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    stubServer({ answers });
    const { router, name } = await openProfile(['/kanban']);
    await userEvent.type(name, ' neu');
    await click('company-profile-save');
    await pass(8);

    await goBack(router);
    await pass(1);
    expect(screen.queryByTestId('confirm-dialog')).not.toBeInTheDocument();
    await pass(1);
    await unconfirmedSave();
    expect(screen.getByRole('button', { name: 'Weiter bearbeiten' })).toHaveFocus();
    await click('confirm-cancel');
    expect(pathOf(router)).toBe('/rechnungen');
    expect(name).toHaveValue('Muster GmbH neu');

    await goBack(router);
    await unconfirmedSave();
    await userEvent.click(screen.getByRole('button', { name: 'Verlassen' }));
    await waitFor(() => expect(pathOf(router)).toBe('/kanban'));
  });

  it('a second Back answers for the first', async () => {
    stubServer();
    const { router, name } = await openProfile(['/calendar', '/kanban']);
    await userEvent.type(name, ' neu');

    await goBack(router);
    await question();
    await goBack(router);
    await question();
    await click('confirm-ok');

    await waitFor(() => expect(pathOf(router)).toBe('/kanban'));
    noQuestion();
  });
});

describe('a form left while its save has no answer (#1529)', () => {
  /** Goes back once the running save has taken 10 seconds, and leaves anyway. */
  async function leaveAnyway(router: Router) {
    await goBack(router);
    await pass(10);
    await unconfirmedSave();
    await click('confirm-ok');
  }
  const banner = () => screen.findByTestId('mutation-error-banner');

  async function sendMessage() {
    await userEvent.type(await screen.findByTestId('project-message-input'), 'Hallo');
    await click('project-message-send');
  }

  /** The e-mail intake up to the save of what was found. */
  async function saveEmail() {
    await click('extract-button');
    await userEvent.type(screen.getByTestId('extract-email-input'), 'Erste Anfrage');
    await click('extract-submit');
    await click('extract-save');
  }
  const found = (name = 'Neu') =>
    json({
      customer: { name, phone: null, email: null, street: null, zip: null, city: null },
      project: { title: null, siteAddress: null },
    });

  it('a saved draft does not leave the page that shows by then', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const answer = deferred<Response>();
    stubServer({ write: () => answer.promise });
    const router = openAs('office', '/rechnungen');
    await click('invoice-draft-edit');
    await userEvent.type(await screen.findByTestId('invoice-line-description-input'), 'Streichen');
    await userEvent.type(screen.getByTestId('invoice-line-unit-price-input'), '10');
    await click('invoice-form-save');
    await act(async () => void router.navigate('/kanban'));
    await pass(10);
    await unconfirmedSave();
    await click('confirm-ok');
    await waitFor(() => expect(pathOf(router)).toBe('/kanban'));

    await act(async () => answer.resolve(json({ ...DRAFT, version: 2 })));
    await pass(1);

    expect(pathOf(router)).toBe('/kanban');
  });

  it('a saved e-mail does not close the dialog opened for the next one', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const answer = deferred<Response>();
    stubServer({ write: (body) => ('text' in body ? found() : answer.promise) });
    const router = openAs('office', '/kanban', ['/calendar']);
    await saveEmail();
    await leaveAnyway(router);
    await waitFor(() => expect(pathOf(router)).toBe('/calendar'));
    await click('extract-button');
    await userEvent.type(screen.getByTestId('extract-email-input'), 'Zweite Anfrage');

    await act(async () => answer.resolve(json(CUSTOMER)));
    await pass(1);

    expect(screen.getByTestId('extract-email-input')).toHaveValue('Zweite Anfrage');
  });

  it.each([
    {
      what: 'an e-mail',
      path: '/kanban',
      save: saveEmail,
    },
    { what: 'a message', path: '/projects/geplant', save: sendMessage },
    {
      what: 'the company data',
      path: '/rechnungen',
      save: async () => {
        const name = await screen.findByTestId('company-profile-companyName-input');
        await userEvent.type(name, ' neu');
        await click('company-profile-save');
      },
    },
  ])('$what: a failure shows in the banner (AC-755)', async ({ path, save }) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const answer = deferred<Response>();
    stubServer({
      answers: { '/api/company-profile': { ...PROFILE, ustId: 'DE123456789' } },
      write: (body) => ('text' in body && path === '/kanban' ? found() : answer.promise),
    });
    const router = openAs('owner', path, ['/calendar']);
    await save();
    await leaveAnyway(router);
    await waitFor(() => expect(pathOf(router)).toBe('/calendar'));

    await act(async () => answer.resolve(refused()));
    expect(await banner()).toHaveTextContent(MESSAGE);

    // Back at the form, the message is not there a second time.
    await act(async () => void router.navigate(path));
    await waitFor(() => expect(pathOf(router)).toBe(path));
    expect(screen.getByText(MESSAGE)).toBeInTheDocument();
  });

  it.each([
    { what: 'a message', path: '/projects/geplant', save: sendMessage },
    {
      what: 'the name of a user',
      path: '/users',
      save: async () => {
        await userEvent.click(await screen.findByRole('cell', { name: 'Name aktiv' }));
        const name = screen.getByTestId('user-panel-displayname-input');
        act(() => name.focus());
        fireEvent.change(name, { target: { value: 'Neuer Name' } });
      },
    },
    {
      what: 'the notes of a project',
      path: '/projects/geplant',
      save: async () => {
        const notes = await screen.findByTestId('project-notes-input');
        act(() => notes.focus());
        fireEvent.change(notes, { target: { value: 'Neue Notiz' } });
      },
    },
  ])('$what: the next user does not see that it failed', async ({ path, save }) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const answer = deferred<Response>();
    const changes = stubServer({
      write: (body) => (Object.keys(body).length > 0 ? answer.promise : json({})),
    });
    openAs('owner', path);
    await save();
    await signOut();
    await pass(10);
    await unconfirmedSave();
    await click('confirm-ok');
    await waitFor(() => expect(changes).toContain(LOGOUT));
    await waitFor(() => expect(useAuthStore.getState().authUser).toBeNull());
    const next = { ...USERS[0]!, id: 'u-next', roles: ['owner' as const], pushMuted: false };
    act(() => useAuthStore.setState({ authUser: next }));

    await act(async () => answer.resolve(refused()));
    await pass(1);

    expect(screen.queryByText(MESSAGE)).not.toBeInTheDocument();
    expect(useAuthStore.getState().authUser?.id).toBe('u-next');
  });

  it('several saves: the 10 seconds count from the oldest', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    stubServer();
    const router = openAs('owner', '/projects/geplant', ['/calendar']);
    await sendMessage();
    await pass(8);
    const notes = screen.getByTestId('project-notes-input');
    act(() => notes.focus());
    fireEvent.change(notes, { target: { value: 'Neue Notiz' } });

    await goBack(router);
    await pass(2);

    await unconfirmedSave();
  });

  describe('its question goes once the save has an answer', () => {
    async function askAboutNotes() {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      const answer = deferred<Response>();
      stubServer({ write: () => answer.promise });
      const router = openAs('owner', '/projects/geplant', ['/calendar']);
      const notes = await screen.findByTestId('project-notes-input');
      act(() => notes.focus());
      fireEvent.change(notes, { target: { value: 'Neue Notiz' } });
      await goBack(router);
      await pass(10);
      await unconfirmedSave();
      return { router, answer };
    }

    it('saved: the user leaves', async () => {
      const { router, answer } = await askAboutNotes();
      await act(async () => answer.resolve(json({ ...PROJECTS[0], notes: 'Neue Notiz' })));

      await waitFor(() => expect(pathOf(router)).toBe('/calendar'));
      expect(screen.queryByTestId('confirm-dialog')).not.toBeInTheDocument();
    });

    it('failed: the usual question takes its place', async () => {
      const { router, answer } = await askAboutNotes();
      await act(async () => answer.resolve(refused()));

      await question();
      expect(pathOf(router)).toBe('/projects/geplant');
    });
  });

  describe('the check for a second customer of the same name', () => {
    const NAMED = [
      {
        form: 'customer create form',
        path: '/customers',
        submit: async () => {
          await click('customer-create-button');
          await userEvent.type(screen.getByTestId('customer-name-input'), CUSTOMER.name);
          await click('customer-submit');
        },
      },
      { form: 'e-mail intake', path: '/kanban', submit: saveEmail },
    ];

    /** `find` answers the search for the name. */
    function stubNames(find: () => unknown) {
      return stubServer({
        answers: { '/api/customers': find },
        write: (body) => ('text' in body ? found(CUSTOMER.name) : new Promise(() => {})),
      });
    }

    it.each(NAMED)('$form: its question is no running save', async ({ path, submit }) => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      const changes = stubNames(() => ({ customers: [CUSTOMER], total: 1 }));
      const router = openAs('office', path, ['/calendar']);
      await submit();
      await screen.findByText(STRINGS.customers.duplicateNameConfirm(CUSTOMER.name));
      await pass(12);
      await click('confirm-ok');
      await waitFor(() => expect(changes).toContain('POST /api/customers'));

      await goBack(router);
      await pass(9);
      expect(screen.queryByTestId('confirm-dialog')).not.toBeInTheDocument();
      await pass(1);
      await unconfirmedSave();
    });

    it.each(
      NAMED.flatMap((row) => [
        { ...row, names: 'a second one', customers: [CUSTOMER] },
        { ...row, names: 'no other', customers: [] },
      ]),
    )(
      '$form: an answer with $names, once it was left, stores and asks nothing',
      async ({ path, submit, customers }) => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        const answer = deferred<unknown>();
        const changes = stubNames(() => answer.promise);
        const router = openAs('office', path, ['/calendar']);
        await submit();
        await leaveAnyway(router);
        await waitFor(() => expect(pathOf(router)).toBe('/calendar'));

        await act(async () => answer.resolve({ customers, total: customers.length }));

        expect(await banner()).toHaveTextContent(STRINGS.errors.mutationFailed);
        expect(screen.queryByTestId('confirm-dialog')).not.toBeInTheDocument();
        expect(changes).not.toContain('POST /api/customers');
      },
    );
  });
});

describe('AC-877: a saved dialog asks nothing', () => {
  it('a draft opened from the invoice list returns there', async () => {
    stubServer({ write: () => json({ ...DRAFT, version: 2 }) });
    const router = openAs('office', '/rechnungen');
    await click('invoice-draft-edit');
    await userEvent.type(await screen.findByTestId('invoice-line-description-input'), 'Streichen');
    await userEvent.type(screen.getByTestId('invoice-line-unit-price-input'), '10');

    await click('invoice-form-save');

    await waitFor(() => expect(pathOf(router)).toBe('/rechnungen'));
    noQuestion();
  });

  it('a changed password', async () => {
    stubServer({ write: () => json({}) });
    openAs('office', '/kanban');
    await click('user-menu-trigger');
    await click('pw-change-button');
    for (const field of ['pw-change-current', 'pw-change-new', 'pw-change-confirm']) {
      await userEvent.type(screen.getByTestId(field), 'Lange Passphrase 1');
    }
    await click('pw-change-submit');
    const done = await screen.findByTestId('pw-change-done');

    await userEvent.keyboard('{Escape}');

    await waitFor(() => expect(done).not.toBeInTheDocument());
    noQuestion();
  });
});

describe('AC-877: discarding', () => {
  it('a draft opened from the invoice list asks once and returns there', async () => {
    stubServer();
    const router = openAs('office', '/rechnungen');
    await click('invoice-draft-edit');
    await userEvent.type(await screen.findByTestId('invoice-line-description-input'), 'Streichen');

    await userEvent.keyboard('{Escape}');
    await question();
    await click('confirm-ok');

    await waitFor(() => expect(pathOf(router)).toBe('/rechnungen'));
    noQuestion();
  });

  it('a draft by going back to another project does not take the form there', async () => {
    stubServer();
    const router = openAs('office', '/projects/geplant');
    await screen.findByText('P-geplant');
    await act(async () => void router.navigate('/projects/faellig'));
    await click('invoice-draft-edit');
    const line = await screen.findByTestId('invoice-line-description-input');
    await userEvent.type(line, 'Streichen');

    await goBack(router);
    await question();
    await click('confirm-ok');

    await screen.findByText('P-geplant');
    expect(screen.queryByTestId('invoice-form')).not.toBeInTheDocument();
  });

  it('a Storno by going back to another invoice does not take the dialog there', async () => {
    const other = { ...ISSUED, id: 'other', number: 'RE-2026-0002' };
    stubServer({ answers: { '/api/invoices/other': other } });
    const router = openAs('office', '/rechnungen/other');
    await screen.findAllByText('RE-2026-0002');
    await act(async () => void router.navigate('/rechnungen/issued'));
    await click('invoice-detail-cancel-button');
    const reason = screen.getByTestId('invoice-cancel-reason-input');
    await userEvent.type(reason, 'Fehler');

    await goBack(router);
    await question();
    await click('confirm-ok');

    await waitFor(() => expect(pathOf(router)).toBe('/rechnungen/other'));
    expect(reason).not.toBeInTheDocument();
  });
});

describe('AC-877: archiving a project with unsaved input', () => {
  const PATCH = 'PATCH /api/projects/geplant';
  const ARCHIVE = 'DELETE /api/projects/geplant';
  const MESSAGE_INPUT = 'project-message-input';
  const NOTES = 'project-notes-input';

  /** A server that archives the project; `saveField` answers a change to a field. */
  function stubArchive(saveField: () => Response | Promise<Response> = refused) {
    let deleted = false;
    const project = () => ({ ...PROJECTS[0]!, deleted });
    return stubServer({
      answers: {
        // The page learns of the archiving only after a moment.
        '/api/projects': async () => {
          await new Promise((resolve) => setTimeout(resolve, 50));
          return { data: deleted ? [] : [project()] };
        },
        '/api/projects/geplant': project,
      },
      write: (body) => {
        if ('notes' in body || 'title' in body) return saveField();
        deleted = true;
        return json({});
      },
    });
  }

  async function typeAndArchive(field: string) {
    const router = openAs('office', '/projects/geplant');
    await userEvent.type(await screen.findByTestId(field), 'Gerüst steht.');
    await click('project-detail-archive');
    await click('confirm-ok');
    return router;
  }

  const UNSAVED = [
    { what: 'an unsent message', field: MESSAGE_INPUT, stored: '', before: [] },
    { what: 'notes whose save fails', field: NOTES, stored: '', before: [PATCH] },
    {
      what: 'a title whose save fails',
      field: 'project-title-edit',
      stored: PROJECTS[0]!.title,
      before: [PATCH],
    },
  ];

  it.each(UNSAVED)('$what: kept, nothing is archived', async ({ field, stored, before }) => {
    const changes = stubArchive();
    const router = await typeAndArchive(field);

    await question();
    await click('confirm-cancel');

    expect(pathOf(router)).toBe('/projects/geplant');
    expect(screen.getByTestId(field)).toHaveValue(`${stored}Gerüst steht.`);
    expect(changes).toEqual(before);
  });

  it.each(UNSAVED)('$what: discarded, archived, not asked again', async ({ field, before }) => {
    const changes = stubArchive();
    const router = await typeAndArchive(field);

    await question();
    await click('confirm-ok');

    await waitFor(() => expect(pathOf(router)).toBe('/projects'));
    noQuestion();
    expect(changes).toEqual([...before, ARCHIVE]);
  });

  it('AC-878: notes are saved first, without asking', async () => {
    const saved = deferred<Response>();
    const changes = stubArchive(() => saved.promise);
    const router = await typeAndArchive(NOTES);
    expect(changes).toEqual([PATCH]);

    await act(async () => saved.resolve(json({ ...PROJECTS[0]!, notes: 'Gerüst steht.' })));

    await waitFor(() => expect(pathOf(router)).toBe('/projects'));
    noQuestion();
    expect(changes).toEqual([PATCH, ARCHIVE]);
  });
});

describe('AC-877, AC-379: after a stale save, the values now stored are the ones to compare with', () => {
  it('customer', async () => {
    stubServer({
      answers: { '/api/customers/c-1': { ...CUSTOMER, name: 'Kunde AG', version: 2 } },
      write: stale,
    });
    openAs('office', '/customers');
    await userEvent.click(await screen.findByRole('cell', { name: CUSTOMER.name }));
    const name = screen.getByTestId('customer-name-input');
    await userEvent.type(name, ' neu');
    await click('customer-save');
    await screen.findByText('Gespeichert: Kunde AG');

    await userEvent.keyboard('{Escape}');
    await question();
    await click('confirm-cancel');
    expect(name).toHaveValue('Kunde GmbH neu');

    fireEvent.change(name, { target: { value: 'Kunde AG' } });
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(name).not.toBeInTheDocument());
  });

  it('invoice draft', async () => {
    stubServer();
    openAs('office', '/projects/faellig');
    await click('invoice-draft-edit');
    const form = await screen.findByTestId('invoice-form');
    await userEvent.type(screen.getByTestId('invoice-line-description-input'), 'Streichen');
    await userEvent.type(screen.getByTestId('invoice-line-unit-price-input'), '10');
    const line = { description: 'Fegen', quantity: 1, unit: '', unitPrice: 20, taxRate: 19 };
    const reloaded = { ...DRAFT, lines: [line], version: 2 };
    stubServer({
      answers: { '/api/invoices': { data: [reloaded], total: 1 } },
      write: stale,
    });
    await click('invoice-form-save');
    await screen.findByTestId('invoice-stored-lines');

    await userEvent.keyboard('{Escape}');
    await question();
    await click('confirm-cancel');

    const enter = (testId: string, value: string) =>
      fireEvent.change(screen.getByTestId(testId), { target: { value } });
    enter('invoice-line-description-input', 'Fegen');
    enter('invoice-line-unit-price-input', '20');
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(form).not.toBeInTheDocument());
  });
});

describe('AC-878: a field that saves when left', () => {
  const PROJECT = {
    path: '/projects/geplant',
    change: 'PATCH /api/projects/geplant',
    record: PROJECTS[0]!,
  };
  const USER = { path: '/users', change: 'PATCH /api/users/aktiv', record: USERS[0]! };
  const FIELDS = [
    { field: 'project-title-edit', text: 'Neuer Titel', ...PROJECT },
    { field: 'project-value-edit', text: '1200', ...PROJECT },
    { field: 'project-notes-input', text: 'Neue Notiz', ...PROJECT },
    { field: 'user-panel-displayname-input', text: 'Neuer Name', ...USER },
    { field: 'user-email-input', text: 'neu@firma.de', ...USER },
  ];

  const closeButton = () => screen.getByRole('button', { name: STRINGS.ui.close });

  /** The focus stays in the field, as when the user presses the browser's Back. */
  async function typeInto({ path, field, text }: (typeof FIELDS)[number]) {
    const router = openAs('owner', path, ['/kanban']);
    if (path === USER.path) {
      await userEvent.click(await screen.findByRole('cell', { name: 'Name aktiv' }));
    }
    const input = await screen.findByTestId<HTMLInputElement>(field);
    const stored = input.value;
    act(() => input.focus());
    const enter = (value: string) => fireEvent.change(input, { target: { value } });
    enter(text);
    return { router, input, putBack: () => enter(stored) };
  }

  it.each(FIELDS)('$field: going back waits for its save and does not ask', async (row) => {
    const answer = deferred<Response>();
    const changes = stubServer({ write: () => answer.promise });
    const { router } = await typeInto(row);

    await goBack(router);
    expect(pathOf(router)).toBe(row.path);
    await act(async () => answer.resolve(json(row.record)));

    await waitFor(() => expect(pathOf(router)).toBe('/kanban'));
    noQuestion();
    expect(changes).toEqual([row.change]);
  });

  it.each(FIELDS)('$field: signing out waits for its save and does not ask', async (row) => {
    const answer = deferred<Response>();
    const changes = stubServer({ write: () => answer.promise });
    await typeInto(row);

    await signOut();
    expect(changes).toEqual([row.change]);
    await act(async () => answer.resolve(json(row.record)));

    await waitFor(() => expect(changes).toEqual([row.change, LOGOUT]));
    noQuestion();
  });

  const WAYS_TO_LEAVE = [
    { how: 'going back', leave: goBack },
    { how: 'switching the view', leave: () => click('view-toggle-kunden') },
    { how: 'signing out', leave: signOut },
  ];

  it.each(FIELDS.flatMap((row) => WAYS_TO_LEAVE.map((way) => ({ ...row, ...way }))))(
    '$field: if its save fails, $how asks and keeps the text (AC-882, AC-755)',
    async ({ leave, ...row }) => {
      const changes = stubServer({ write: refused });
      const { router, input } = await typeInto(row);

      await leave(router);
      await question();
      await click('confirm-cancel');
      expect(pathOf(router)).toBe(row.path);
      expect(input).toHaveValue(row.text);
      // `getByText` also fails on a second one.
      expect(screen.getByText(MESSAGE)).toBeInTheDocument();

      await leave(router);
      await question();
      expect(changes).toEqual([row.change]);
    },
  );

  describe('a save without an answer does not keep the user (#1529)', () => {
    it.each([
      { left: (router: Router) => pathOf(router) === '/kanban', ...WAYS_TO_LEAVE[0]! },
      { left: (router: Router) => pathOf(router) === '/customers', ...WAYS_TO_LEAVE[1]! },
      { left: (_: Router, changes: string[]) => changes.includes(LOGOUT), ...WAYS_TO_LEAVE[2]! },
    ])('$how asks after 10 seconds', async ({ leave, left }) => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      const changes = stubServer();
      const { router } = await typeInto(FIELDS[2]!);

      await leave(router);
      await pass(9);
      expect(screen.queryByTestId('confirm-dialog')).not.toBeInTheDocument();
      await pass(1);
      await unconfirmedSave();
      expect(left(router, changes)).toBe(false);
      await click('confirm-ok');

      await waitFor(() => expect(left(router, changes)).toBe(true));
    });

    it('the 10 seconds count from the save, not from leaving', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      stubServer();
      const { router, input } = await typeInto(FIELDS[2]!);
      act(() => input.blur());
      await pass(8);

      await goBack(router);
      await pass(2);

      await unconfirmedSave();
    });

    it('closing the user panel asks after 10 seconds', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      stubServer();
      const { input } = await typeInto(FIELDS[4]!);

      await userEvent.click(closeButton());
      await pass(10);
      await unconfirmedSave();
      expect(input).toBeInTheDocument();
      await click('confirm-ok');

      await waitFor(() => expect(input).not.toBeInTheDocument());
    });
  });

  describe('text typed while leaving waits for the save', () => {
    /** Stubs a server that stores each change once it is answered. */
    function stubSlowSaves() {
      const sent: { body: Record<string, unknown>; answer: () => Promise<void> }[] = [];
      let stored = PROJECT.record;
      stubServer({
        write: (body) => {
          const response = deferred<Response>();
          sent.push({
            body,
            answer: () =>
              act(async () => {
                stored = { ...stored, ...body };
                response.resolve(json(stored));
              }),
          });
          return response.promise;
        },
      });
      return sent;
    }
    const bodies = (sent: ReturnType<typeof stubSlowSaves>) => sent.map(({ body }) => body);
    const typeOn = (field: string, value: string) => {
      const input = screen.getByTestId(field);
      act(() => input.focus());
      fireEvent.change(input, { target: { value } });
    };
    const [, , NOTES] = FIELDS;

    it.each([
      { where: 'the same field', field: 'project-notes-input', before: 'Neue Notiz' },
      { where: 'another field', field: 'project-title-edit', before: PROJECT.record.title },
    ])('typing on in $where is not cut off meanwhile', async ({ field, before }) => {
      const sent = stubSlowSaves();
      const { router } = await typeInto(NOTES!);
      await goBack(router);

      await userEvent.type(screen.getByTestId(field), ' Neubau Halle');

      expect(screen.getByTestId(field)).toHaveValue(`${before} Neubau Halle`);
      expect(screen.getByTestId(field)).toHaveFocus();
      expect(sent).toHaveLength(1);
      await sent[0]!.answer();
      await sent[1]!.answer();
      await waitFor(() => expect(pathOf(router)).toBe('/kanban'));
    });

    it.each([
      { typed: 'more text', text: 'Neue Notiz und noch ein Satz' },
      { typed: 'the text stored before', text: '', stored: null },
    ])('$typed is saved too, before the page changes', async ({ text, stored = text }) => {
      const sent = stubSlowSaves();
      const { router } = await typeInto(NOTES!);
      await click('view-toggle-kunden');
      typeOn('project-notes-input', text);

      await sent[0]!.answer();

      expect(pathOf(router)).toBe(PROJECT.path);
      expect(bodies(sent)).toEqual([{ notes: 'Neue Notiz' }, { notes: stored }]);
      await sent[1]!.answer();
      await waitFor(() => expect(pathOf(router)).toBe('/customers'));
      noQuestion();
      expect(sent).toHaveLength(2);
    });

    it('is saved too in a field that was saved before another one', async () => {
      const sent = stubSlowSaves();
      const { router } = await typeInto(NOTES!);
      typeOn('project-title-edit', 'Neuer Titel');
      await click('view-toggle-kunden');
      expect(bodies(sent)).toEqual([{ notes: 'Neue Notiz' }, { title: 'Neuer Titel' }]);
      await sent[0]!.answer();
      typeOn('project-notes-input', 'Noch eine Notiz');

      await sent[1]!.answer();

      expect(pathOf(router)).toBe(PROJECT.path);
      expect(bodies(sent)[2]).toEqual({ notes: 'Noch eine Notiz' });
      await sent[2]!.answer();
      await waitFor(() => expect(pathOf(router)).toBe('/customers'));
    });

    it('is asked about if it cannot be saved', async () => {
      const sent = stubSlowSaves();
      const { router } = await typeInto(FIELDS[1]!);
      await click('view-toggle-kunden');
      typeOn('project-value-edit', '12abc');

      await sent[0]!.answer();

      await question();
      expect(pathOf(router)).toBe(PROJECT.path);
      expect(screen.getByTestId('project-value-edit')).toHaveValue('12abc');
    });
  });

  it.each(WAYS_TO_LEAVE.slice(0, 2))(
    'a session that ends with the save asks nothing: $how',
    async (row) => {
      stubServer({ write: () => json({ code: 'UNAUTHENTICATED', message: MESSAGE }, 401) });
      const { router } = await typeInto(FIELDS[0]!);

      await row.leave(router);

      expect(await screen.findByLabelText('Benutzername')).toBeInTheDocument();
      expect(useConfirmStore.getState().isOpen).toBe(false);
    },
  );

  it('an unsaved text is given up on demand', async () => {
    stubServer({ write: refused });
    const { router } = await typeInto(FIELDS[0]!);

    await goBack(router);
    await question();
    await click('confirm-ok');

    await waitFor(() => expect(pathOf(router)).toBe('/kanban'));
  });

  it.each([
    { how: 'the close button', leave: () => userEvent.click(closeButton()) },
    {
      how: 'Escape',
      leave: async () => {
        await userEvent.tab();
        await screen.findByText(MESSAGE);
        await userEvent.keyboard('{Escape}');
      },
    },
  ])('if its save fails, $how asks before it closes the user panel (AC-882)', async ({ leave }) => {
    stubServer({ write: refused });
    const { input } = await typeInto(FIELDS.find((f) => f.path === USER.path)!);

    await leave();
    await question();
    await click('confirm-cancel');
    expect(input).toHaveValue('Neuer Name');
    expect(screen.getByText(MESSAGE)).toBeInTheDocument();

    await userEvent.click(closeButton());
    await question();
    await click('confirm-ok');
    await waitFor(() => expect(input).not.toBeInTheDocument());
  });

  it('going back while Escape asks for the field asks too (AC-877)', async () => {
    const changes = stubServer();
    const { router } = await typeInto(FIELDS.find((f) => f.path === USER.path)!);
    await userEvent.keyboard('{Escape}');
    await question();

    await goBack(router);

    await question();
    expect(pathOf(router)).toBe(USER.path);
    expect(changes).toEqual([]);
  });

  it.each(FIELDS)('$field: counts as unsaved only while its text differs', async (row) => {
    stubServer();
    const { putBack } = await typeInto(row);
    expect(reloadAsks()).toBe(true);

    putBack();

    expect(reloadAsks()).toBe(false);
  });
});
