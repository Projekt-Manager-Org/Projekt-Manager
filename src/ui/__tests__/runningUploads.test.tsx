/**
 * Leaving while an upload to a project runs: signing out (AC-880), a reload
 * (AC-879) and another view (AC-827).
 *
 * <App /> with the real stores and API client; only `fetch` is stubbed. That
 * the browser then shows its question: `e2e/unsaved-input.spec.ts`.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { STRINGS } from '@/config/strings';
import { useAttachmentStore } from '@/state/attachmentStore';
import { useCompanyProfileStore } from '@/state/companyProfileStore';
import { useConfirmStore } from '@/state/confirmStore';
import { useToastStore } from '@/state/toastStore';
import { deferred } from '@/test/dialogInFlight';
import { openAs, reloadAsks, stubServer } from '@/test/stubbedApp';

const PROJECT = '/projects/geplant';
const LOGOUT = 'POST /api/auth/logout';
const QUESTION = 'Es laufen noch Uploads. Trotzdem abmelden?';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const click = async (testId: string) => userEvent.click(await screen.findByTestId(testId));
const noQuestion = () => expect(screen.queryByTestId('confirm-dialog')).not.toBeInTheDocument();
const signOut = async () => {
  await click('user-menu-trigger');
  await click('logout-button');
};

/** Opens the project and picks a file; its upload runs until a request stays unanswered. */
async function startUpload(changes: string[], before: string[] = []) {
  const router = openAs('owner', PROJECT, before);
  const file = new File([new Uint8Array([1])], 'plan.pdf', { type: 'application/pdf' });
  await userEvent.upload(await screen.findByTestId('attachment-binary-input'), file);
  await waitFor(() => expect(changes).not.toEqual([]));
  return router;
}

afterEach(() => {
  const { pendingUploads, cancelUpload } = useAttachmentStore.getState();
  act(() => Object.keys(pendingUploads).forEach(cancelUpload));
  if (useConfirmStore.getState().isOpen) useConfirmStore.getState().resolve(false);
  useCompanyProfileStore.setState({ data: null });
  useToastStore.setState({ toasts: [] });
  localStorage.clear();
  vi.unstubAllGlobals();
});

describe('AC-880: signing out while an upload runs', () => {
  it('asks, and signs out only when the user confirms', async () => {
    const changes = stubServer();
    await startUpload(changes);

    await signOut();
    expect(await screen.findByText(QUESTION)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Angemeldet bleiben' })).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    noQuestion();
    expect(changes).not.toContain(LOGOUT);
    expect(screen.getByTestId('upload-progress-region')).toHaveTextContent('plan.pdf');

    await signOut();
    await click('confirm-ok');
    await waitFor(() => expect(changes).toContain(LOGOUT));
  });

  it('asks nothing about a failed upload', async () => {
    const changes = stubServer({ write: () => json({ code: 'SERVER_ERROR', message: 'x' }, 500) });
    await startUpload(changes);
    await screen.findByTestId('upload-failed-row');

    await signOut();

    await waitFor(() => expect(changes).toContain(LOGOUT));
    noQuestion();
  });

  describe('the upload arrives while the question is open', () => {
    async function arriveDuringQuestion() {
      const completed = deferred<Response>();
      const envelope = 'age-encryption.org/v1\n-> stub\n';
      const header = btoa(`\0\0\0${String.fromCharCode(envelope.length)}${envelope}`);
      const answers = [
        json({ attachment: { id: 'att-1' }, originalHeader: header }),
        json({ originalUpload: { url: 'https://storage.test/att-1', headers: {} } }),
        new Response(null),
        completed.promise,
      ];
      const changes = stubServer({ write: () => answers.shift() ?? json({}) });
      await startUpload(changes);
      await waitFor(() => expect(changes).toHaveLength(4));
      await signOut();
      await screen.findByText(QUESTION);
      await act(async () => completed.resolve(json({})));
      await screen.findByText(STRINGS.attachments.uploadSuccessToast('plan.pdf'));
      return changes;
    }

    it('staying keeps the user signed in, and the next time nothing is asked', async () => {
      const changes = await arriveDuringQuestion();

      await click('confirm-cancel');
      noQuestion();
      expect(changes).not.toContain(LOGOUT);

      await signOut();
      await waitFor(() => expect(changes).toContain(LOGOUT));
      noQuestion();
    });

    it('confirming signs out', async () => {
      const changes = await arriveDuringQuestion();

      await click('confirm-ok');

      await waitFor(() => expect(changes).toContain(LOGOUT));
    });
  });

  it('asks about unsaved input after that, and drops none unless both are confirmed (AC-877)', async () => {
    const changes = stubServer();
    const router = await startUpload(changes);
    await act(async () => void router.navigate('/rechnungen'));
    const name = await screen.findByTestId('company-profile-companyName-input');
    await userEvent.type(name, ' neu');

    await signOut();
    await screen.findByText(QUESTION);
    await click('confirm-ok');
    await screen.findByText(STRINGS.ui.discardInputConfirm);
    expect(screen.getByTestId('confirm-cancel')).toHaveFocus();
    await click('confirm-cancel');
    noQuestion();
    expect(changes).not.toContain(LOGOUT);
    expect(name).toHaveValue('Muster GmbH neu');

    await signOut();
    await screen.findByText(QUESTION);
    await click('confirm-ok');
    await screen.findByText(STRINGS.ui.discardInputConfirm);
    await click('confirm-ok');
    await waitFor(() => expect(changes).toContain(LOGOUT));
  });
});

describe('AC-827: another view asks nothing while an upload runs', () => {
  it.each([
    {
      how: 'going back',
      leave: (router: ReturnType<typeof openAs>) => act(async () => void router.navigate(-1)),
    },
    { how: 'switching the view', leave: () => click('view-toggle-kanban') },
  ])('$how', async ({ leave }) => {
    const changes = stubServer();
    const router = await startUpload(changes, ['/kanban']);

    await leave(router);

    await waitFor(() => expect(router.state.location.pathname).toBe('/kanban'));
    noQuestion();
  });
});

describe('AC-879: a reload asks only while an upload runs', () => {
  it('until it fails', async () => {
    const answer = deferred<Response>();
    const changes = stubServer({ write: () => answer.promise });
    await startUpload(changes);
    expect(reloadAsks()).toBe(true);

    await act(async () => answer.resolve(json({ code: 'SERVER_ERROR', message: 'x' }, 500)));
    await screen.findByTestId('upload-failed-row');

    expect(reloadAsks()).toBe(false);
  });
});
