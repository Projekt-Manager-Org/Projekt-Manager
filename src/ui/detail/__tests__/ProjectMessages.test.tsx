/**
 * The messages on the project page (ui/project-detail.md §8.15.12). <App /> with
 * the real stores and API client; only `fetch` is stubbed. What the server
 * stores: `project-messages.test.ts`.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ProjectMessage } from '@/domain/types';
import { STRINGS } from '@/config/strings';
import { useConfirmStore } from '@/state/confirmStore';
import { deferred } from '@/test/dialogInFlight';
import { openAs, reloadAsks, stubServer } from '@/test/stubbedApp';

const message = (overrides: Partial<ProjectMessage>): ProjectMessage => ({
  id: 'm-1',
  projectId: 'geplant',
  text: 'Gerüst steht.',
  createdAt: '2027-01-04T06:42:00.000Z',
  createdBy: { id: 'u-jan', displayName: 'Jan Nowak' },
  ...overrides,
});
const LIST = '/api/projects/geplant/messages';
const SEND = `POST ${LIST}`;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
const refused = () =>
  json({ code: 'SERVER_ERROR', message: 'Ein interner Fehler ist aufgetreten.' }, 500);

const section = () => screen.findByRole('region', { name: 'Nachrichten' });
const input = () =>
  screen.findByRole<HTMLTextAreaElement>('textbox', { name: 'Nachricht schreiben' });
const sendButton = () => screen.getByRole('button', { name: 'Senden' });
const entries = async () => within(await section()).findAllByRole('listitem');

afterEach(() => {
  if (useConfirmStore.getState().isOpen) useConfirmStore.getState().resolve(false);
  vi.unstubAllGlobals();
});

describe('the list', () => {
  it('AC-899: author, time and text of each message, oldest first', async () => {
    const text = 'Gerüst steht.\nNordseite ist noch feucht.';
    stubServer({
      answers: {
        [LIST]: {
          data: [
            message({ text }),
            message({ id: 'm-2', createdAt: '2027-07-01T22:05:00.000Z', createdBy: null }),
          ],
        },
      },
    });
    openAs('worker', '/projects/geplant');

    const [first, second] = await entries();

    expect(first).toHaveTextContent('Jan Nowak · 04.01.2027, 07:42');
    const shown = within(first!).getByText((_, el) => el?.textContent === text);
    expect(shown).toHaveStyle({ whiteSpace: 'pre-wrap' });
    // The author's user is deleted; summer time, past midnight.
    expect(second).toHaveTextContent('Benutzer · 02.07.2027, 00:05');
  });

  it('AC-900: the user’s own messages say so, and no others', async () => {
    const own = { id: 'u-me', displayName: 'Name u-me' };
    stubServer({
      answers: {
        [LIST]: {
          data: [
            message({}),
            message({ id: 'm-2', createdBy: own }),
            message({ id: 'm-3', createdBy: null }),
          ],
        },
      },
    });
    openAs('office', '/projects/geplant');

    const marked = (await entries()).map((entry) => entry.textContent.includes('(Sie)'));
    expect(marked).toEqual([false, true, false]);
  });

  it('says that there are none', async () => {
    stubServer();
    openAs('office', '/projects/geplant');
    expect(await within(await section()).findByText('Noch keine Nachrichten')).toBeInTheDocument();
  });

  it('AC-904: a failed load shows its error instead of an empty list, and can be repeated', async () => {
    let answer: () => unknown = refused;
    stubServer({ answers: { [LIST]: () => answer() } });
    openAs('office', '/projects/geplant');

    const alert = await within(await section()).findByRole('alert');
    expect(alert).toHaveTextContent('Ein interner Fehler ist aufgetreten.');
    expect(screen.queryByText('Noch keine Nachrichten')).not.toBeInTheDocument();

    answer = () => ({ data: [message({})] });
    await userEvent.click(within(alert).getByRole('button', { name: 'Erneut versuchen' }));

    expect(await entries()).toHaveLength(1);
    expect(alert).not.toBeInTheDocument();
  });
});

describe('sending', () => {
  /** A server that keeps each sent message open until it is answered. */
  function stubSends() {
    const stored: ProjectMessage[] = [];
    const sent: { body: Record<string, unknown>; answer: (r: Response) => Promise<void> }[] = [];
    const changes = stubServer({
      answers: { [LIST]: () => ({ data: stored }) },
      write: (body) => {
        const response = deferred<Response>();
        sent.push({ body, answer: (r) => act(async () => response.resolve(r)) });
        return response.promise;
      },
    });
    const store = async (index: number) => {
      const { id, text } = sent[index]!.body as { id: string; text: string };
      const created = message({ id, text });
      stored.push(created);
      await sent[index]!.answer(json(created, 201));
    };
    return { sent, changes, store };
  }

  it('AC-896: Enter starts a new line, Senden sends, the message appears', async () => {
    const { sent, changes, store } = stubSends();
    openAs('worker', '/projects/geplant');

    await userEvent.type(await input(), '  Gerüst steht.{Enter}Nordseite feucht. {Enter}');
    expect(changes).toEqual([]);
    await userEvent.click(sendButton());

    expect(changes).toEqual([SEND]);
    expect(sent[0]!.body).toEqual({
      id: expect.stringMatching(/^[0-9a-f-]{36}$/) as string,
      text: 'Gerüst steht.\nNordseite feucht.',
    });
    await store(0);
    expect(await entries()).toHaveLength(1);
    expect(await input()).toHaveValue('');
    expect(reloadAsks()).toBe(false);
  });

  it.each(['Control', 'Meta'])('#1584: %s+Enter sends as Senden does', async (key) => {
    const { sent, changes, store } = stubSends();
    openAs('worker', '/projects/geplant');
    const pressShortcut = () => userEvent.keyboard(`{${key}>}{Enter}{/${key}}`);

    await userEvent.type(await input(), ' ');
    await pressShortcut();
    expect(changes).toEqual([]);

    await userEvent.type(await input(), 'Gerüst steht.');
    await pressShortcut();
    await pressShortcut();
    expect(changes).toEqual([SEND]);
    expect(sent[0]!.body).toMatchObject({ text: 'Gerüst steht.' });
    await store(0);
    expect(await input()).toHaveValue('');
  });

  it('AC-903: is not repeated while it runs', async () => {
    const { changes, store } = stubSends();
    openAs('worker', '/projects/geplant');
    await userEvent.type(await input(), 'Gerüst steht.');
    const button = sendButton();

    // Twice before React renders, and once after.
    act(() => {
      button.click();
      button.click();
    });
    await userEvent.click(button);

    expect(changes).toEqual([SEND]);
    // What is typed meanwhile would be lost with the sent text.
    await userEvent.type(await input(), ' Mehr');
    expect(await input()).toHaveValue('Gerüst steht.');

    await store(0);
    await userEvent.type(await input(), 'Fertig.');
    await userEvent.click(sendButton());
    expect(changes).toEqual([SEND, SEND]);
  });

  it('AC-902, AC-755: a failure keeps the text and shows the error', async () => {
    const { sent } = stubSends();
    openAs('worker', '/projects/geplant');
    await userEvent.type(await input(), 'Gerüst steht.');
    await userEvent.click(sendButton());

    await sent[0]!.answer(refused());

    expect(await input()).toHaveValue('Gerüst steht.');
    expect(within(await section()).getByRole('alert')).toHaveTextContent(
      'Ein interner Fehler ist aufgetreten.',
    );
    expect(reloadAsks()).toBe(true);
  });

  it('AC-811: sent again after a failure, the message has the same ID, another text a new one', async () => {
    const { sent, store } = stubSends();
    openAs('worker', '/projects/geplant');
    const send = async () => {
      await userEvent.click(sendButton());
      return sent.at(-1)!;
    };
    await userEvent.type(await input(), 'Gerüst steht.');
    await (await send()).answer(refused());
    await (await send()).answer(refused());
    await userEvent.type(await input(), ' Endlich.');
    await send();
    await store(2);
    await userEvent.type(await input(), 'Gerüst steht. Endlich.');
    await send();

    const ids = sent.map(({ body }) => body.id);
    expect(ids[1]).toBe(ids[0]);
    expect(new Set(ids).size).toBe(3);
  });

  it('AC-897: neither a blank nor an overlong text is sent, and the limit is named', async () => {
    const { sent, changes } = stubSends();
    openAs('worker', '/projects/geplant');
    const enter = async (value: string) => fireEvent.change(await input(), { target: { value } });

    await enter(' \n ');
    expect(sendButton()).toBeDisabled();

    await enter('🎨'.repeat(2001));
    expect(sendButton()).toBeDisabled();
    expect(within(await section()).getByText(/höchstens 2\.000 Zeichen/)).toBeInTheDocument();
    // Not cut off silently.
    expect([...(await input()).value]).toHaveLength(2001);

    await enter('🎨'.repeat(2000));
    expect(screen.queryByText(/höchstens 2\.000 Zeichen/)).not.toBeInTheDocument();
    await userEvent.click(sendButton());
    expect(changes).toEqual([SEND]);
    expect([...(sent[0]!.body.text as string)]).toHaveLength(2000);
  });

  it('AC-877, AC-879: unsent text asks before the user leaves the page', async () => {
    stubSends();
    const router = openAs('worker', '/projects/geplant', ['/my-projects']);
    await userEvent.type(await input(), 'Gerüst');
    expect(reloadAsks()).toBe(true);

    await act(async () => void router.navigate(-1));

    expect(await screen.findByText(STRINGS.ui.discardInputConfirm)).toBeInTheDocument();
    expect(await input()).toHaveValue('Gerüst');
  });
});

describe('an archived project', () => {
  it('AC-901: shows its messages and offers no input', async () => {
    stubServer({ answers: { '/api/projects/archiviert/messages': { data: [message({})] } } });
    openAs('owner', '/projects/archiviert');

    expect(await entries()).toHaveLength(1);
    expect(within(await section()).queryByRole('textbox')).not.toBeInTheDocument();
    expect(within(await section()).queryByRole('button')).not.toBeInTheDocument();
  });
});
