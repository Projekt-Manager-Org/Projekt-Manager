/**
 * ProjectDetailPage — the page at `/projects/:id`.
 *
 * A worker not assigned to the project lands on the not-permitted surface
 * (AC-149). The Kunde and Baustelle edit forms open only for a caller who
 * may save them (AC-121).
 *
 * `Archivieren` asks for confirmation naming the project and archives only
 * once confirmed (AC-814); `Endgültig löschen` asks for confirmation naming
 * the project and warning that its data is lost for good (AC-505).
 *
 * A failed archive, restore or purge reaches the mutation error banner
 * (AC-755, #1207).
 *
 * Uploads outlive the page (AC-827, AC-828); the open page follows an
 * archive, a permanent delete or a changed assignment by another user
 * (AC-277).
 *
 * Network surface is mocked at the API-client boundary; real stores
 * and router context run.
 */

import { describe, it, expect, vi, beforeEach, beforeAll } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Routes, Route } from 'react-router';
import type { ApiResult } from '@/api/client';
import { ATTACHMENT_CONFIG } from '@/config/attachmentConfig';
import { STRINGS } from '@/config/strings';
import type { Attachment, Customer, Project } from '@/domain/types';
import type { Invoice } from '@/domain/invoice';
import { deferred } from '@/test/dialogInFlight';

type ProjectResult = ApiResult<Project>;

const projectGetMock = vi.fn<(id: string) => Promise<ProjectResult>>();
const attachmentListMock = vi.fn<() => Promise<ApiResult<{ data: Attachment[] }>>>();
const invoiceListMock = vi.fn<() => Promise<ApiResult<{ data: Invoice[]; total: number }>>>();
const projectPurgeMock = vi.fn<(id: string) => Promise<ApiResult<null>>>();

vi.mock('@/api/client', async (importActual) => {
  const actual = (await importActual()) as Record<string, unknown>;
  return {
    ...actual,
    projectApi: {
      list: vi.fn().mockResolvedValue({ ok: true, data: { data: [], total: 0 } }),
      get: (...args: unknown[]) => projectGetMock(...(args as Parameters<typeof projectGetMock>)),
      create: vi.fn(),
      update: vi.fn(),
      updateDates: vi.fn(),
      delete: vi.fn(),
      purge: (...args: unknown[]) =>
        projectPurgeMock(...(args as Parameters<typeof projectPurgeMock>)),
      restore: vi.fn(),
      transitionForward: vi.fn(),
      transitionBackward: vi.fn(),
    },
    customerApi: {
      list: vi.fn().mockResolvedValue({ ok: true, data: { customers: [], total: 0 } }),
      get: vi.fn(),
    },
    userApi: {
      list: vi.fn().mockResolvedValue({ ok: true, data: { users: [], total: 0 } }),
    },
    authApi: {
      login: vi.fn(),
      logout: vi.fn(),
      me: vi.fn().mockResolvedValue({ ok: false }),
      changePassword: vi.fn(),
    },
    attachmentApi: {
      list: () => attachmentListMock(),
      initUpload: vi.fn(),
      signUpload: vi.fn(),
      completeUpload: vi.fn(),
      delete: vi.fn(),
      downloadUrl: vi.fn(),
      // Per-blob bulk wire shape — replaces the
      // legacy server-side zip-URL endpoint per ADR-0024.
      bulkFetch: vi.fn(),
    },
    auditApi: {
      list: vi.fn().mockResolvedValue({ ok: true, data: { data: [], nextCursor: null } }),
    },
    invoicesApi: {
      list: vi.fn().mockResolvedValue({ ok: true, data: { data: [], total: 0 } }),
      listByProject: () => invoiceListMock(),
      getById: vi.fn(),
      createDraft: vi.fn(),
      updateDraft: vi.fn(),
      deleteDraft: vi.fn(),
      issue: vi.fn(),
      cancel: vi.fn(),
      pdfUrl: (id: string) => `/api/invoices/${id}/pdf`,
    },
  };
});

const { ProjectDetailPage } = await import('@/ui/detail/ProjectDetailPage');
const { ConfirmDialog } = await import('@/ui/common/ConfirmDialog');
const { useAuthStore } = await import('@/state/authStore');
const { useProjectStore } = await import('@/state/projectStore');
const { useAttachmentStore } = await import('@/state/attachmentStore');
const { useToastStore } = await import('@/state/toastStore');
const { attachmentApi, projectApi } = await import('@/api/client');

const CUSTOMER: Customer = {
  id: 'c-1',
  version: 1,
  name: 'Kunde GmbH',
  phone: null,
  email: null,
  address: null,
  ustId: null,
  notes: null,
  createdAt: '2026-03-30T00:00:00Z',
  updatedAt: '2026-03-30T00:00:00Z',
  createdBy: null,
  updatedBy: null,
};

function makeProject(overrides: Partial<Project> = {}): Project {
  return {
    id: 'p-42',
    number: 'P-042',
    title: 'Dachsanierung',
    status: 'geplant',
    statusChangedAt: '2026-04-01T00:00:00Z',
    plannedStart: '2026-05-01',
    plannedEnd: '2026-06-01',
    customerId: 'c-1',
    customer: CUSTOMER,
    siteAddress: null,
    assignedWorkers: [
      { userId: 'u-worker-1', displayName: 'Anna Arbeiter' },
      { userId: 'u-worker-2', displayName: 'Bernd Bauer' },
    ],
    estimatedValue: 15000,
    notes: 'Kundennotiz',
    deleted: false,
    createdAt: '2026-03-30T00:00:00Z',
    updatedAt: '2026-04-01T00:00:00Z',
    createdBy: null,
    updatedBy: null,
    ...overrides,
  };
}

function setAuthUser(roles: string[], id = 'u-owner'): void {
  useAuthStore.setState({
    authUser: {
      id,
      username: 'user',
      displayName: 'Test',
      roles,
      email: null,
      themePreference: 'system',
      pushMuted: false,
    },
    authError: null,
    sessionChecked: true,
  });
}

beforeAll(() => {
  // jsdom lacks matchMedia; KanbanBoard and friends probe it on mount.
  if (!window.matchMedia) {
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      value: (query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => false,
      }),
    });
  }
});

beforeEach(() => {
  projectGetMock.mockReset();
  projectGetMock.mockResolvedValue({ ok: true, data: makeProject() });
  attachmentListMock.mockReset();
  attachmentListMock.mockResolvedValue({ ok: true, data: { data: [] } });
  invoiceListMock.mockReset();
  invoiceListMock.mockResolvedValue({ ok: true, data: { data: [], total: 0 } });
  vi.mocked(projectApi.delete).mockReset();
  vi.mocked(projectApi.restore).mockReset();
  projectPurgeMock.mockReset();
  // Never settles: the test asserts the dispatch, not the store's follow-up.
  projectPurgeMock.mockReturnValue(new Promise(() => {}));
  useAuthStore.setState({ authUser: null, authError: null, sessionChecked: true });
  useProjectStore.setState({
    projects: [makeProject()],
    mutationInFlight: {},
    mutationError: null,
  });
});

function renderAt(path: string): ReturnType<typeof render> {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/projects/:id" element={<ProjectDetailPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

describe('ProjectDetailPage — out-of-scope worker surface (AC-149 mirror)', () => {
  it('renders the not-permitted surface when the server reports NOT_PERMITTED', async () => {
    // A worker not assigned to the project: the server answers
    // 403 NOT_PERMITTED per the attachment-scope + project-detail
    // policy. The page must surface the not-permitted copy, not a
    // stale or empty detail view.
    setAuthUser(['worker'], 'u-worker-outside');
    projectGetMock.mockResolvedValue({
      ok: false,
      error: { code: 'NOT_PERMITTED', message: 'Keine Berechtigung.' },
      category: 'authorization',
      sessionExpired: false,
    });

    renderAt('/projects/p-42');

    expect(await screen.findByTestId('not-permitted-view')).toBeInTheDocument();
    // The detail shell is not mounted on the not-permitted branch.
    expect(screen.queryByTestId('project-detail-core')).not.toBeInTheDocument();
  });
});

describe('ProjectDetailPage — camera FAB MIME gate', () => {
  beforeEach(() => {
    // Replace uploadFile with an observable no-op so the test can
    // assert call-site behaviour without spinning up the full upload
    // orchestrator (which would hit the `attachmentApi.initUpload`
    // stub at `vi.fn()` and crash on an undefined response).
    const uploadFileStub = vi.fn().mockResolvedValue(undefined);
    useAttachmentStore.setState({
      uploadFile: uploadFileStub as unknown as ReturnType<
        typeof useAttachmentStore.getState
      >['uploadFile'],
      pendingUploads: {},
      byProject: {},
    });
    useToastStore.setState({ toasts: [] });
  });

  it('AC-406: rejects a non-whitelisted MIME (e.g. HEIC) with a toast and does not dispatch uploadFile', async () => {
    // Mirror of UploadCta.dispatchUpload's whitelist gate. Without
    // this check a HEIC from an exotic camera app reaches the upload
    // orchestrator, trips the per-file size cap at the post-pipeline
    // check, and surfaces the misleading "Datei zu groß" banner.
    setAuthUser(['owner']);
    renderAt('/projects/p-42');

    const fab = await screen.findByTestId('detail-camera-capture');
    const input = fab.querySelector('input[type="file"]') as HTMLInputElement;
    expect(input).toBeTruthy();

    const heic = new File([new Uint8Array([1, 2, 3])], 'photo.heic', { type: 'image/heic' });
    // `applyAccept: false` — the browser's `accept` attribute is a
    // hint, not a gate (this is exactly why we need the JS-level
    // whitelist check). userEvent's default is to simulate the
    // browser's hint and skip mismatched files, which would mean the
    // onChange handler never fires in this test. Turning off the
    // hint simulates a browser that let the file through, which is
    // the behaviour the gate exists to defend against.
    await userEvent.upload(input, heic, { applyAccept: false });

    const uploadFileMock = useAttachmentStore.getState().uploadFile as unknown as ReturnType<
      typeof vi.fn
    >;
    expect(uploadFileMock).not.toHaveBeenCalled();

    const toasts = useToastStore.getState().toasts;
    expect(toasts).toHaveLength(1);
    expect(toasts[0].kind).toBe('error');
    expect(toasts[0].message).toContain('photo.heic');
    expect(toasts[0].message).toContain('Dateityp nicht unterstützt');
  });

  it('dispatches uploadFile for a whitelisted photo MIME (image/jpeg)', async () => {
    // Happy path: a regular JPEG from the camera roll or phone camera
    // reaches uploadFile with the `foto` label and `hasThumbnail: true`
    // — the FAB's canonical contract.
    setAuthUser(['owner']);
    renderAt('/projects/p-42');

    const fab = await screen.findByTestId('detail-camera-capture');
    const input = fab.querySelector('input[type="file"]') as HTMLInputElement;

    const jpeg = new File([new Uint8Array([1, 2, 3])], 'photo.jpg', { type: 'image/jpeg' });
    await userEvent.upload(input, jpeg);

    const uploadFileMock = useAttachmentStore.getState().uploadFile as unknown as ReturnType<
      typeof vi.fn
    >;
    await waitFor(() => {
      expect(uploadFileMock).toHaveBeenCalledTimes(1);
    });
    expect(uploadFileMock).toHaveBeenCalledWith(
      'p-42',
      expect.any(File),
      expect.objectContaining({ label: 'foto', hasThumbnail: true }),
    );
    expect(useToastStore.getState().toasts).toHaveLength(0);
  });
});

describe('ProjectDetailPage — leaving the page during an upload (AC-827, AC-828)', () => {
  type InitResult = Awaited<ReturnType<typeof attachmentApi.initUpload>>;

  /** Starts an upload of `dach.jpg`, held at its first request, and leaves the page. */
  async function leaveDuringUpload(): Promise<(answer: InitResult) => void> {
    setAuthUser(['owner']);
    useAttachmentStore.setState(useAttachmentStore.getInitialState(), true);
    useToastStore.setState({ toasts: [] });
    const init = deferred<InitResult>();
    vi.mocked(attachmentApi.initUpload).mockReset().mockReturnValue(init.promise);
    const page = renderAt('/projects/p-42');
    const file = new File([new Uint8Array([1])], 'dach.jpg', { type: 'image/jpeg' });
    await userEvent.upload(await screen.findByTestId('attachment-photo-input'), file);
    await waitFor(() => expect(attachmentApi.initUpload).toHaveBeenCalledTimes(1));
    page.unmount();
    return init.resolve;
  }

  it('AC-827: the upload goes on to its next step', async () => {
    vi.mocked(attachmentApi.signUpload)
      .mockReset()
      .mockReturnValue(new Promise(() => {}));
    const answerInit = await leaveDuringUpload();
    // A version-2 header (ADR-0024 § Self-describing objects): u32 BE length, envelope.
    const envelope = Buffer.from('age-encryption.org/v1\n-> stub\n');
    const length = Buffer.alloc(4);
    length.writeUInt32BE(envelope.length, 0);

    answerInit({
      ok: true,
      data: {
        attachment: { id: 'att-1' } as Attachment,
        originalHeader: Buffer.concat([length, envelope]).toString('base64'),
      },
    });

    await waitFor(() => expect(attachmentApi.signUpload).toHaveBeenCalledTimes(1));
  });

  it('AC-828: a failure shows a message naming the file, and the project lists it', async () => {
    const answerInit = await leaveDuringUpload();

    answerInit({
      ok: false,
      error: { code: 'SERVER_ERROR', message: 'Speicher nicht erreichbar.' },
      category: 'server_error',
      sessionExpired: false,
    });

    await waitFor(() => expect(useToastStore.getState().toasts).toHaveLength(1));
    expect(useToastStore.getState().toasts[0]).toMatchObject({
      kind: 'error',
      message: expect.stringContaining('dach.jpg'),
    });
    renderAt('/projects/p-42');
    expect(await screen.findByTestId('upload-failed-row')).toHaveTextContent('dach.jpg');
  });
});

describe('ProjectDetailPage — the open project leaves the active list (AC-277)', () => {
  /** What the live refetch does when another user archived or deleted the project. */
  const dropFromActiveList = () => act(() => useProjectStore.setState({ projects: [] }));

  it('AC-277: archived by another user, the page shows it as archived with its current values', async () => {
    setAuthUser(['owner']);
    renderAt('/projects/p-42');
    await screen.findByTestId('project-detail-page');
    projectGetMock.mockResolvedValue({
      ok: true,
      data: makeProject({ deleted: true, title: 'Dachsanierung Nord' }),
    });

    dropFromActiveList();

    expect(await screen.findByTestId('project-archived-badge')).toBeInTheDocument();
    expect(screen.getByText('Dachsanierung Nord')).toBeInTheDocument();
  });

  it('AC-277: deleted for good by another user, the page shows that it no longer exists', async () => {
    setAuthUser(['owner']);
    renderAt('/projects/p-42');
    await screen.findByTestId('project-detail-page');
    projectGetMock.mockResolvedValue({
      ok: false,
      error: { code: 'NOT_FOUND', message: 'Nicht gefunden.' },
      category: 'not_found',
      sessionExpired: false,
    });

    dropFromActiveList();

    expect(await screen.findByTestId('project-detail-not-found')).toBeInTheDocument();
  });

  it('AC-277: a worker taken off the project loses the page, and gets it back when assigned again', async () => {
    setAuthUser(['worker'], 'u-worker-1');
    renderAt('/projects/p-42');
    await screen.findByTestId('project-detail-page');
    projectGetMock.mockResolvedValue({
      ok: false,
      error: { code: 'NOT_PERMITTED', message: 'Keine Berechtigung.' },
      category: 'authorization',
      sessionExpired: false,
    });

    dropFromActiveList();
    expect(await screen.findByTestId('not-permitted-view')).toBeInTheDocument();

    projectGetMock.mockResolvedValue({ ok: true, data: makeProject() });
    act(() => useProjectStore.setState({ projects: [makeProject()] }));
    expect(await screen.findByTestId('project-detail-page')).toBeInTheDocument();
  });
});

describe('AC-121: ProjectDetailPage — the Kunde and Baustelle edit forms only for a caller who may save them', () => {
  // Kunde needs customer:write, Baustelle project:update; the owner holds
  // both, the bookkeeper neither. The owner rows keep the selectors honest.
  it.each([
    { role: 'owner', line: 'project-detail-customer', form: 'customer-save', offered: true },
    { role: 'bookkeeper', line: 'project-detail-customer', form: 'customer-save', offered: false },
    {
      role: 'owner',
      line: 'project-detail-site-address',
      form: 'site-address-modal',
      offered: true,
    },
    {
      role: 'bookkeeper',
      line: 'project-detail-site-address',
      form: 'site-address-modal',
      offered: false,
    },
  ])('$line for $role: offered $offered', async ({ role, line, form, offered }) => {
    setAuthUser([role]);
    renderAt('/projects/p-42');

    const lineEl = await screen.findByTestId(line);
    expect(lineEl.closest('[role="button"]') !== null).toBe(offered);

    await userEvent.click(lineEl);
    if (offered) expect(await screen.findByTestId(form)).toBeInTheDocument();
    else expect(screen.queryByTestId(form)).toBeNull();
  });
});

// The form half of an edit: the page saves on blur. That the server stores it
// is projects-crud.test.ts.
describe('ProjectDetailPage — leaving an edited field sends that field and no other (AC-480)', () => {
  beforeEach(() => {
    for (const request of [projectApi.update, projectApi.updateDates]) {
      vi.mocked(request).mockReset();
      vi.mocked(request).mockResolvedValue({ ok: true, data: makeProject() });
    }
    setAuthUser(['owner']);
  });

  it.each([
    { testId: 'project-title-edit', typed: 'Neuer Titel', sent: { title: 'Neuer Titel' } },
    { testId: 'project-value-edit', typed: '1234,5', sent: { estimatedValue: 1234.5 } },
    { testId: 'project-value-edit', typed: '', sent: { estimatedValue: null } },
    { testId: 'project-notes-input', typed: 'Neue Notiz', sent: { notes: 'Neue Notiz' } },
    { testId: 'project-notes-input', typed: '', sent: { notes: null } },
    { testId: 'project-detail-start', typed: '2026-05-10', sent: { plannedStart: '2026-05-10' } },
    { testId: 'project-detail-end', typed: '2026-06-10', sent: { plannedEnd: '2026-06-10' } },
    { testId: 'project-detail-end', typed: '', sent: { plannedEnd: null } },
  ])('$testId: "$typed"', async ({ testId, typed, sent }) => {
    renderAt('/projects/p-42');
    const input = await screen.findByTestId(testId);

    await userEvent.clear(input);
    if (typed) await userEvent.type(input, typed);
    await userEvent.tab();

    const isDate = 'plannedStart' in sent || 'plannedEnd' in sent;
    const [request, other] = isDate
      ? [projectApi.updateDates, projectApi.update]
      : [projectApi.update, projectApi.updateDates];
    await waitFor(() => expect(request).toHaveBeenCalledExactlyOnceWith('p-42', sent));
    expect(other).not.toHaveBeenCalled();
  });
});

describe('ProjectDetailPage — a failed edit shows the error and the stored value (AC-754, AC-755)', () => {
  const FAILURE = 'Ein interner Fehler ist aufgetreten.';

  beforeEach(() => {
    vi.mocked(projectApi.update).mockReset();
    vi.mocked(projectApi.update).mockResolvedValue({
      ok: false,
      error: { code: 'SERVER_ERROR', message: FAILURE },
      category: 'server_error',
      sessionExpired: false,
    });
    setAuthUser(['owner']);
  });

  it.each([
    { field: 'title', testId: 'project-title-edit', typed: 'Neuer Titel', stored: 'Dachsanierung' },
    { field: 'estimated value', testId: 'project-value-edit', typed: '1234', stored: '15000' },
    { field: 'notes', testId: 'project-notes-input', typed: 'Neue Notiz', stored: 'Kundennotiz' },
  ])('$field', async ({ testId, typed, stored }) => {
    renderAt('/projects/p-42');
    const input = (await screen.findByTestId(testId)) as HTMLInputElement | HTMLTextAreaElement;

    await userEvent.clear(input);
    await userEvent.type(input, typed);
    await userEvent.tab();

    await waitFor(() => expect(input).toHaveValue(stored));
    expect(useProjectStore.getState().mutationError).toBe(FAILURE);
    expect(projectApi.update).toHaveBeenCalledTimes(1);
  });

  it('shows the value stored while the failed save was in flight, not the older one', async () => {
    let fail!: () => void;
    vi.mocked(projectApi.update).mockImplementation(
      () =>
        new Promise((resolve) => {
          fail = () =>
            resolve({
              ok: false,
              error: { code: 'SERVER_ERROR', message: FAILURE },
              category: 'server_error',
              sessionExpired: false,
            });
        }),
    );
    renderAt('/projects/p-42');
    const input = (await screen.findByTestId('project-title-edit')) as HTMLTextAreaElement;

    await userEvent.clear(input);
    await userEvent.type(input, 'Neuer Titel');
    await userEvent.tab();
    await waitFor(() => expect(projectApi.update).toHaveBeenCalledTimes(1));

    // A refetch lands another user's title while the save is in flight.
    act(() => {
      useProjectStore.setState({ projects: [makeProject({ title: 'Fremd geändert' })] });
    });
    act(() => fail());

    await waitFor(() => expect(useProjectStore.getState().mutationError).toBe(FAILURE));
    await waitFor(() => expect(input).toHaveValue('Fremd geändert'));
  });

  it('site address: the modal stays open and shows the message', async () => {
    renderAt('/projects/p-42');
    await userEvent.click(await screen.findByTestId('project-detail-site-address-edit'));
    await screen.findByTestId('site-address-modal');

    await userEvent.click(screen.getByTestId('project-site-save'));

    expect(await screen.findByTestId('project-site-address-error')).toHaveTextContent(FAILURE);
    expect(screen.getByTestId('site-address-modal')).toBeInTheDocument();
    expect(projectApi.update).toHaveBeenCalledTimes(1);
  });
});

function makeAttachment(overrides: Partial<Attachment>): Attachment {
  return {
    id: 'att-1',
    projectId: 'p-42',
    status: 'ready',
    kind: 'binary',
    label: 'sonstiges',
    fileName: 'plan.pdf',
    mimeType: 'application/pdf',
    sizeBytes: 200_000,
    originalKey: 'proj/p-42/att-1/o.pdf',
    thumbKey: null,
    hasThumbnail: false,
    hiddenAt: null,
    createdAt: '2026-04-20T10:00:00Z',
    createdBy: { id: 'u-w1', displayName: 'Anna Arbeiter' },
    ...overrides,
  };
}

// The notation itself is pinned in src/ui/utils/__tests__/decimalInput.test.ts.
describe('ProjectDetailPage — estimated value entry (AC-821)', () => {
  const valueInput = () => screen.findByTestId('project-value-edit');

  beforeEach(() => {
    vi.mocked(projectApi.update).mockReset();
    vi.mocked(projectApi.update).mockResolvedValue({ ok: true, data: makeProject() });
    setAuthUser(['owner']);
  });

  it('sends what was typed in German notation', async () => {
    renderAt('/projects/p-42');
    const input = await valueInput();
    await userEvent.clear(input);
    await userEvent.type(input, '8.500,00');
    await userEvent.tab();

    await waitFor(() =>
      expect(projectApi.update).toHaveBeenCalledExactlyOnceWith('p-42', { estimatedValue: 8500 }),
    );
  });

  it('shows the stored value with a decimal comma', async () => {
    const project = makeProject({ estimatedValue: 15000.5 });
    projectGetMock.mockResolvedValue({ ok: true, data: project });
    useProjectStore.setState({ projects: [project] });
    renderAt('/projects/p-42');
    expect(await valueInput()).toHaveValue('15000,5');
  });

  it('shows the stored value again when the same number was typed with separators', async () => {
    renderAt('/projects/p-42');
    const input = await valueInput();
    await userEvent.clear(input);
    await userEvent.type(input, '15.000,00');
    await userEvent.tab();

    expect(input).toHaveValue('15000');
  });

  it('AC-754, AC-755: a value that is no number is not sent, and the stored one returns with a message', async () => {
    renderAt('/projects/p-42');
    const input = await valueInput();
    await userEvent.clear(input);
    await userEvent.type(input, '12abc');
    await userEvent.tab();

    expect(input).toHaveValue('15000');
    expect(useProjectStore.getState().mutationError).toBe(STRINGS.errors.invalidNumber);
    expect(projectApi.update).not.toHaveBeenCalled();
  });
});

describe('ProjectDetailPage — archived project (AC-820)', () => {
  it('AC-820: shows that the project is archived', async () => {
    const archived = makeProject({ deleted: true });
    projectGetMock.mockResolvedValue({ ok: true, data: archived });
    useProjectStore.setState({ projects: [archived] });
    setAuthUser(['owner']);
    renderAt('/projects/p-42');

    expect(await screen.findByTestId('project-detail-archived-notice')).toHaveTextContent(
      /archiviert/i,
    );
  });
});

describe('ProjectDetailPage — a failed archive, restore or purge shows the error (AC-755, #1207)', () => {
  const FAILURE = 'Ein interner Fehler ist aufgetreten.';
  const refused = {
    ok: false as const,
    error: { code: 'SERVER_ERROR', message: FAILURE },
    category: 'server_error' as const,
    sessionExpired: false,
  };

  it.each([
    {
      action: 'archive',
      deleted: false,
      refuse: () => vi.mocked(projectApi.delete).mockResolvedValue(refused),
    },
    {
      action: 'restore',
      deleted: true,
      refuse: () => vi.mocked(projectApi.restore).mockResolvedValue(refused),
    },
    { action: 'purge', deleted: true, refuse: () => projectPurgeMock.mockResolvedValue(refused) },
  ])('$action', async ({ action, deleted, refuse }) => {
    const project = makeProject({ deleted });
    projectGetMock.mockResolvedValue({ ok: true, data: project });
    useProjectStore.setState({ projects: [project] });
    refuse();
    setAuthUser(['owner']);
    render(
      <MemoryRouter initialEntries={['/projects/p-42']}>
        <Routes>
          <Route path="/projects/:id" element={<ProjectDetailPage />} />
        </Routes>
        <ConfirmDialog />
      </MemoryRouter>,
    );

    await userEvent.click(await screen.findByTestId(`project-detail-${action}`));
    await userEvent.click(screen.getByTestId('confirm-ok'));

    await waitFor(() => expect(useProjectStore.getState().mutationError).toBe(FAILURE));
  });
});

describe('ProjectDetailPage — archive (AC-814)', () => {
  it('AC-814: asks for confirmation naming the project and archives only once confirmed', async () => {
    // Never settles: the test asserts the dispatch, not the store's follow-up.
    vi.mocked(projectApi.delete).mockReturnValue(new Promise(() => {}));
    setAuthUser(['owner']);
    render(
      <MemoryRouter initialEntries={['/projects/p-42']}>
        <Routes>
          <Route path="/projects/:id" element={<ProjectDetailPage />} />
        </Routes>
        <ConfirmDialog />
      </MemoryRouter>,
    );
    const archive = await screen.findByTestId('project-detail-archive');

    await userEvent.click(archive);
    const message = screen.getByRole('dialog').getAttribute('aria-describedby');
    const text = document.getElementById(message!)!.textContent;
    expect(text).toContain('P-042');
    expect(text).toContain('Dachsanierung');
    expect(projectApi.delete).not.toHaveBeenCalled();

    await userEvent.click(screen.getByTestId('confirm-cancel'));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(projectApi.delete).not.toHaveBeenCalled();

    await userEvent.click(archive);
    await userEvent.click(screen.getByTestId('confirm-ok'));
    expect(projectApi.delete).toHaveBeenCalledExactlyOnceWith('p-42');
  });
});

describe('ProjectDetailPage — permanent delete (AC-505)', () => {
  it('AC-505: asks for confirmation naming the project and warning its data is lost for good', async () => {
    const archived = makeProject({ deleted: true });
    projectGetMock.mockResolvedValue({ ok: true, data: archived });
    useProjectStore.setState({ projects: [archived] });
    setAuthUser(['owner']);
    render(
      <MemoryRouter initialEntries={['/projects/p-42']}>
        <Routes>
          <Route path="/projects/:id" element={<ProjectDetailPage />} />
        </Routes>
        <ConfirmDialog />
      </MemoryRouter>,
    );
    const purge = await screen.findByTestId('project-detail-purge');

    await userEvent.click(purge);
    // The message itself carries the warning — a dialog title or the
    // button label alone would not. German for "data … lost for good".
    const message = screen.getByRole('dialog').getAttribute('aria-describedby');
    const text = document.getElementById(message!)!.textContent;
    expect(text).toContain('P-042');
    expect(text).toContain('Dachsanierung');
    expect(text).toMatch(/endgültig/i);
    expect(text).toMatch(/Daten/);
    expect(text).toMatch(/verloren/);
    expect(projectPurgeMock).not.toHaveBeenCalled();

    await userEvent.click(screen.getByTestId('confirm-cancel'));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(projectPurgeMock).not.toHaveBeenCalled();

    await userEvent.click(purge);
    await userEvent.click(screen.getByTestId('confirm-ok'));
    expect(projectPurgeMock).toHaveBeenCalledExactlyOnceWith('p-42');
  });
});

describe('ProjectDetailPage — Alle herunterladen (AC-804)', () => {
  it('downloads every ready attachment as one ZIP, past the bulk-download caps', async () => {
    const ready = Array.from({ length: ATTACHMENT_CONFIG.bulkDownloadMaxFiles + 5 }, (_, i) =>
      makeAttachment({ id: `att-${i}`, fileName: `plan-${i}.pdf` }),
    );
    attachmentListMock.mockResolvedValue({
      ok: true,
      data: { data: [...ready, makeAttachment({ id: 'att-pending', status: 'pending' })] },
    });
    const downloadZipStub = vi.fn().mockResolvedValue(undefined);
    useAttachmentStore.setState({
      downloadZip: downloadZipStub as unknown as ReturnType<
        typeof useAttachmentStore.getState
      >['downloadZip'],
    });
    setAuthUser(['owner']);
    renderAt('/projects/p-42');

    const button = await screen.findByTestId('project-download-all');
    await waitFor(() => expect(button).toBeEnabled());
    await userEvent.click(button);

    await waitFor(() => expect(downloadZipStub).toHaveBeenCalledTimes(1));
    const [projectId, ids, fileName] = downloadZipStub.mock.calls[0]!;
    expect(projectId).toBe('p-42');
    expect(new Set(ids)).toEqual(new Set(ready.map((a) => a.id)));
    expect(fileName).toMatch(/\.zip$/);
  });
});
