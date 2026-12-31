/**
 * InvoiceSection — draft-editor close navigation (UX fix).
 *
 * When the editor is opened by clicking a draft row on the standalone
 * `/rechnungen?projectId=<id>` filtered list, the row navigates here
 * via router state carrying a `returnTo` URL. The editor's onClose
 * honors that state and returns the user to the filtered list —
 * otherwise (in-page CTAs, fresh load) the close stays on the project
 * page and just strips the `editDraft` URL param.
 *
 * Also: the totals preview survives a typed value that overflows a double,
 * the tax-rate select follows the tax mode (ui/invoices.md §8.16.2), and the
 * recipient's USt-IdNr. is pre-filled and editable, with unchanged fields
 * left to the server pre-fill.
 *
 * AC-729: the `Ausstellen` / `Verwerfen` confirmation acts on the version
 * it opened on — a live refresh behind it changes neither the preview nor
 * the version sent — and the server's conflict refusal (AC-375) reaches the
 * user. AC-720: an open form or Storno dialog survives such a refresh.
 *
 * AC-728: both confirmations preview the whole draft. AC-837: a refused issue
 * names the missing fields. AC-948: a draft that lacks one is refused before
 * the question.
 *
 * AC-821, AC-822: quantity and unit price in German notation; a value that is
 * no number is marked and not saved. The notation itself is pinned in
 * `src/ui/utils/__tests__/decimalInput.test.ts`.
 *
 * AC-949: what is typed on entering either replaces its content.
 *
 * AC-683: a new draft starts with the company profile's default tax mode.
 *
 * AC-757: the draft form and the cancel dialog are locked while their
 * request is in flight.
 *
 * A retry from the same draft form carries the same client-supplied id
 * (ARCHITECTURE.md). AC-762: a create refused as an idempotency conflict
 * closes the form and refreshes the invoices.
 *
 * AC-379: a draft saved from a stale form keeps the user's entries beside the
 * current values.
 *
 * AC-933, AC-937, AC-947: which type a button creates, and where an
 * Abschlagsrechnung is named as one.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Routes, Route, useLocation } from 'react-router';
import type { ApiResult, InvoiceCancelResult } from '@/api/client';
import type { Customer, Project } from '@/domain/types';
import type { CompanyProfile, Invoice, TaxMode } from '@/domain/invoice';
import { STRINGS } from '@/config/strings';
import { STATE_KEYS, type WorkflowState } from '@/config/stateConfig';
import { deferred, expectDialogLocked } from '@/test/dialogInFlight';

type InvoiceListResult = ApiResult<{ data: Invoice[]; total: number }>;
const listByProjectMock = vi.fn<(projectId: string) => Promise<InvoiceListResult>>();

const getProfileMock = vi.fn<() => Promise<ApiResult<CompanyProfile>>>();

vi.mock('@/api/client', async (importActual) => {
  const actual = (await importActual()) as Record<string, unknown>;
  return {
    ...actual,
    invoicesApi: {
      list: vi.fn().mockResolvedValue({ ok: true, data: { data: [], total: 0 } }),
      listByProject: (...args: unknown[]) =>
        listByProjectMock(...(args as Parameters<typeof listByProjectMock>)),
      getById: vi.fn(),
      createDraft: vi.fn(),
      updateDraft: vi.fn(),
      deleteDraft: vi.fn(),
      issue: vi.fn(),
      cancel: vi.fn(),
      pdfUrl: (id: string) => `/api/invoices/${id}/pdf`,
    },
    companyProfileApi: {
      get: () => getProfileMock(),
      put: vi.fn(),
    },
    authApi: {
      login: vi.fn(),
      logout: vi.fn(),
      me: vi.fn().mockResolvedValue({ ok: false }),
    },
  };
});

const { InvoiceSection } = await import('@/ui/detail/invoice/InvoiceSection');
const { ConfirmDialog } = await import('@/ui/common/ConfirmDialog');
const { invoicesApi } = await import('@/api/client');
const { useAuthStore } = await import('@/state/authStore');
const { useConfirmStore } = await import('@/state/confirmStore');
const { useCompanyProfileStore } = await import('@/state/companyProfileStore');
const { useInvoiceStore } = await import('@/state/invoiceStore');
const { useProjectStore } = await import('@/state/projectStore');

const CUSTOMER: Customer = {
  id: 'c-1',
  version: 1,
  name: 'Kunde GmbH',
  phone: null,
  email: null,
  address: { street: 'Gartenweg 2', zip: '10117', city: 'Berlin' },
  ustId: null,
  notes: null,
  createdAt: '2026-03-30T00:00:00Z',
  updatedAt: '2026-03-30T00:00:00Z',
  createdBy: null,
  updatedBy: null,
};

function makeProject(overrides: Partial<Project> = {}): Project {
  return {
    id: 'proj-abc',
    number: 'P-042',
    title: 'Dachsanierung',
    status: 'rechnung_faellig',
    statusChangedAt: '2026-04-01T00:00:00Z',
    plannedStart: '2026-05-01',
    plannedEnd: '2026-06-01',
    customerId: 'c-1',
    customer: CUSTOMER,
    siteAddress: null,
    assignedWorkers: [],
    estimatedValue: null,
    notes: null,
    deleted: false,
    createdAt: '2026-04-01T00:00:00Z',
    updatedAt: '2026-04-01T00:00:00Z',
    createdBy: null,
    updatedBy: null,
    ...overrides,
  };
}

function makeDraft(overrides: Partial<Invoice> = {}): Invoice {
  return {
    id: 'draft-1',
    number: null,
    status: 'draft',
    projectId: 'proj-abc',
    cancellationOf: null,
    type: 'final',
    deductions: [],
    issuer: {
      companyName: 'Test GmbH',
      address: { street: 'Hauptstr. 1', zip: '10115', city: 'Berlin' },
      taxId: '12/345/67890',
      ustId: 'DE123456789',
      iban: null,
      footerText: null,
    },
    recipient: {
      name: 'Kunde GmbH',
      address: { street: 'Gartenweg 2', zip: '10117', city: 'Berlin' },
      ustId: null,
    },
    lines: [
      {
        description: 'Anstrich Fassade',
        quantity: 1,
        unit: 'pauschal',
        unitPrice: 1500,
        lineTotal: 1500,
        taxRate: 19,
      },
    ],
    taxMode: 'standard',
    profile: 'zugferd-en16931',
    totals: {
      perRate: [{ taxRate: 19, netSubtotal: 1500, taxAmount: 285 }],
      netGrandTotal: 1500,
      taxGrandTotal: 285,
      grossGrandTotal: 1785,
    },
    issueDate: null,
    performanceDate: '2026-04-10',
    cancellationReason: null,
    renderedPdfBinaryDescriptorId: null,
    projectArchived: false,
    version: 1,
    createdAt: '2026-04-10T00:00:00Z',
    updatedAt: '2026-04-10T00:00:00Z',
    createdBy: null,
    updatedBy: null,
    ...overrides,
  };
}

function makeProfile(defaultTaxMode: TaxMode): CompanyProfile {
  return {
    id: 'profile-1',
    companyName: 'Test GmbH',
    address: { street: 'Hauptstr. 1', zip: '10115', city: 'Berlin' },
    taxId: '12/345/67890',
    ustId: 'DE123456789',
    iban: null,
    accentColor: null,
    footerText: null,
    defaultTaxMode,
    version: 1,
    updatedAt: '2026-04-01T00:00:00Z',
    updatedBy: null,
  };
}

function setAuthUser(roles: string[]): void {
  useAuthStore.setState({
    authUser: {
      id: 'u-1',
      username: 'owner',
      displayName: 'Owner',
      roles,
      email: null,
      themePreference: 'system',
      pushMuted: false,
    },
    authError: null,
    sessionChecked: true,
  });
}

function LocationProbe() {
  const loc = useLocation();
  return (
    <span data-testid="location-probe">
      {loc.pathname}
      {loc.search}
    </span>
  );
}

beforeEach(() => {
  getProfileMock.mockReset();
  getProfileMock.mockResolvedValue({ ok: true, data: makeProfile('standard') });
  useCompanyProfileStore.setState({ data: null });
  listByProjectMock.mockReset();
  listByProjectMock.mockResolvedValue({ ok: true, data: { data: [makeDraft()], total: 1 } });
  setAuthUser(['owner']);
  useProjectStore.setState({
    projects: [makeProject()],
    mutationInFlight: {},
    mutationError: null,
  });
  useInvoiceStore.setState({
    byProject: {},
    loadingByProject: {},
    errorByProject: {},
  });
  // A confirmation left open would show in the next test.
  useConfirmStore.setState(useConfirmStore.getInitialState());
});

interface RenderOptions {
  state?: { returnTo?: unknown };
  search?: string;
  projectStatus?: WorkflowState;
}

function renderSection(opts: RenderOptions = {}) {
  const entry = {
    pathname: '/projects/proj-abc',
    search: opts.search ?? '?editDraft=draft-1',
    state: opts.state ?? null,
  };
  render(
    <MemoryRouter initialEntries={[entry]}>
      <Routes>
        <Route
          path="/projects/:projectId"
          element={
            <>
              <InvoiceSection
                projectId="proj-abc"
                projectStatus={opts.projectStatus ?? 'rechnung_faellig'}
                archived={false}
              />
              <LocationProbe />
              <ConfirmDialog />
            </>
          }
        />
        <Route path="/rechnungen" element={<LocationProbe />} />
      </Routes>
    </MemoryRouter>,
  );
}

describe('InvoiceSection — draft editor onClose navigation', () => {
  it('returns the user to the originating /rechnungen list when state.returnTo points there', async () => {
    renderSection({ state: { returnTo: '/rechnungen?projectId=proj-abc' } });

    // The deep-link `editDraft` opens the form automatically.
    await screen.findByTestId('invoice-form');

    const cancelButton = screen.getByRole('button', { name: 'Abbrechen' });
    await userEvent.click(cancelButton);

    await waitFor(() => {
      expect(screen.getByTestId('location-probe')).toHaveTextContent(
        '/rechnungen?projectId=proj-abc',
      );
    });
  });

  it('stays on the project page and strips the editDraft param when no returnTo state is present', async () => {
    renderSection();

    await screen.findByTestId('invoice-form');

    const cancelButton = screen.getByRole('button', { name: 'Abbrechen' });
    await userEvent.click(cancelButton);

    await waitFor(() => {
      expect(screen.queryByTestId('invoice-form')).toBeNull();
    });
    expect(screen.getByTestId('location-probe')).toHaveTextContent('/projects/proj-abc');
    expect(screen.getByTestId('location-probe')).not.toHaveTextContent('editDraft');
  });

  it('ignores a returnTo that does not start with /rechnungen (strict prefix guard)', async () => {
    renderSection({ state: { returnTo: '/projects/other-project' } });

    await screen.findByTestId('invoice-form');

    const cancelButton = screen.getByRole('button', { name: 'Abbrechen' });
    await userEvent.click(cancelButton);

    await waitFor(() => {
      expect(screen.queryByTestId('invoice-form')).toBeNull();
    });
    expect(screen.getByTestId('location-probe')).toHaveTextContent('/projects/proj-abc');
    expect(screen.getByTestId('location-probe')).not.toHaveTextContent('editDraft');
  });

  it('ignores a non-string returnTo (defensive narrowing)', async () => {
    renderSection({ state: { returnTo: 42 } });

    await screen.findByTestId('invoice-form');

    const cancelButton = screen.getByRole('button', { name: 'Abbrechen' });
    await userEvent.click(cancelButton);

    await waitFor(() => {
      expect(screen.queryByTestId('invoice-form')).toBeNull();
    });
    expect(screen.getByTestId('location-probe')).toHaveTextContent('/projects/proj-abc');
  });
});

describe('InvoiceSection — draft editor totals preview', () => {
  it('shows a placeholder instead of crashing when a typed line overflows', async () => {
    renderSection();
    await screen.findByTestId('invoice-form');

    const quantity = screen.getAllByTestId(/^invoice-line-quantity-input/)[0]!;
    const unitPrice = screen.getAllByTestId(/^invoice-line-unit-price-input/)[0]!;
    // Each is a finite double, their product is not.
    fireEvent.change(quantity, { target: { value: '9'.repeat(200) } });
    fireEvent.change(unitPrice, { target: { value: '9'.repeat(200) } });

    expect(screen.getByTestId('invoice-totals-net')).toHaveTextContent('—');
  });
});

describe('InvoiceSection — invoice types', () => {
  const ABSCHLAG_STATES: WorkflowState[] = ['beauftragt', 'geplant', 'in_arbeit', 'abnahme'];
  const button = (name: string) => screen.queryByRole('button', { name });

  it.each(STATE_KEYS)(
    'offers in %s the type that can be issued there (ui/project-detail.md §8.15.11)',
    async (projectStatus) => {
      renderSection({ search: '', projectStatus });
      await screen.findByTestId('invoice-row-draft-1');
      expect(button('Neue Rechnung') !== null).toBe(projectStatus === 'rechnung_faellig');
      expect(button('Neue Abschlagsrechnung') !== null).toBe(
        ABSCHLAG_STATES.includes(projectStatus),
      );
    },
  );

  // Opened earlier, the form would never ask for the received amounts.
  it('AC-934: offers a new invoice only once the invoices of the project are there', async () => {
    let arrive!: () => void;
    listByProjectMock.mockReturnValue(
      new Promise((resolve) => {
        arrive = () => resolve({ ok: true, data: { data: [], total: 0 } });
      }),
    );
    renderSection({ search: '' });
    await waitFor(() => expect(listByProjectMock).toHaveBeenCalled());
    expect(button('Neue Rechnung')).toBeNull();
    arrive();
    expect(await screen.findByRole('button', { name: 'Neue Rechnung' })).toBeVisible();
  });

  it.each([
    ['Neue Rechnung', 'rechnung_faellig', 'final'],
    ['Neue Abschlagsrechnung', 'in_arbeit', 'abschlag'],
  ] as const)('AC-933: %s creates its type', async (name, projectStatus, type) => {
    vi.mocked(invoicesApi.createDraft).mockReset();
    vi.mocked(invoicesApi.createDraft).mockResolvedValue({ ok: true, data: makeDraft() });
    renderSection({ search: '', projectStatus });
    await userEvent.click(await screen.findByRole('button', { name }));
    await userEvent.type(screen.getByTestId('invoice-line-description-input'), 'Anstrich');
    await userEvent.type(screen.getByTestId('invoice-line-unit-price-input'), '100');
    await userEvent.click(screen.getByTestId('invoice-form-save'));
    await waitFor(() => expect(invoicesApi.createDraft).toHaveBeenCalledTimes(1));
    expect(vi.mocked(invoicesApi.createDraft).mock.calls[0]![1].type).toBe(type);
  });

  it('AC-933: a stored Abschlagsrechnung draft opens as one (ui/invoices.md §8.16.2)', async () => {
    const draft = makeDraft({ type: 'abschlag' });
    const issued = makeDraft({
      id: 'issued',
      number: 'RE-2026-0001',
      type: 'abschlag',
      status: 'issued',
      issueDate: '2026-04-10',
    });
    listByProjectMock.mockResolvedValue({ ok: true, data: { data: [draft, issued], total: 2 } });
    renderSection({ search: '', projectStatus: 'in_arbeit' });
    await userEvent.click(await screen.findByTestId('invoice-draft-edit'));
    expect(screen.getByRole('dialog', { name: /Abschlagsrechnung/ })).toBeVisible();
    expect(screen.getByLabelText('Voraussichtliches Leistungsdatum')).toBeVisible();
    // A final invoice would deduct the issued one.
    expect(screen.queryByText('Erhaltene Abschläge')).toBeNull();
  });

  it('AC-947: marks an Abschlagsrechnung and its Storno, and no other invoice', async () => {
    const issued = { status: 'issued', issueDate: '2026-04-10' } as const;
    const invoices = [
      makeDraft({ ...issued, id: 'abschlag', number: 'RE-2026-0001', type: 'abschlag' }),
      makeDraft({
        ...issued,
        id: 'storno',
        number: 'ST-2026-0001',
        cancellationOf: 'abschlag',
        type: 'abschlag',
      }),
      makeDraft({ ...issued, id: 'final', number: 'RE-2026-0002' }),
    ];
    listByProjectMock.mockResolvedValue({ ok: true, data: { data: invoices, total: 3 } });
    renderSection({ search: '' });
    expect(await screen.findByTestId('invoice-row-abschlag')).toHaveTextContent('Abschlag');
    expect(screen.getByTestId('invoice-row-storno')).toHaveTextContent('Abschlag');
    expect(screen.getByTestId('invoice-row-final')).not.toHaveTextContent('Abschlag');
  });

  describe.each([
    ['Ausstellen', 'invoice-issue-button'],
    ['Verwerfen', 'invoice-draft-delete'],
  ])('AC-937: the %s confirmation', (_name, testId) => {
    async function confirmation(draft: Invoice): Promise<HTMLElement> {
      listByProjectMock.mockResolvedValue({ ok: true, data: { data: [draft], total: 1 } });
      renderSection({ search: '' });
      await userEvent.click(await screen.findByTestId(testId));
      return screen.getByTestId('confirm-dialog');
    }

    it('names an Abschlagsrechnung as one', async () => {
      expect(await confirmation(makeDraft({ type: 'abschlag' }))).toHaveTextContent(
        'Abschlagsrechnung',
      );
    });

    it('does not name a final invoice so', async () => {
      expect(await confirmation(makeDraft())).not.toHaveTextContent('Abschlagsrechnung');
    });

    it("shows a final invoice's deductions", async () => {
      const deductions = [
        {
          invoiceId: 'a-1',
          number: 'RE-2026-0007',
          issueDate: '2026-03-02',
          cancelled: false,
          received: 900,
          perRate: [{ taxRate: 19, net: 756.3 }],
        },
      ];
      const dialog = await confirmation(makeDraft({ deductions }));
      expect(dialog).toHaveTextContent('RE-2026-0007');
      expect(dialog).toHaveTextContent('756,30');
    });
  });
});

describe('InvoiceSection — quantity and unit price entry', () => {
  const quantity = () => screen.getByTestId('invoice-line-quantity-input');
  const unitPrice = () => screen.getByTestId('invoice-line-unit-price-input');
  const save = () => userEvent.click(screen.getByTestId('invoice-form-save'));
  const sentLine = () => vi.mocked(invoicesApi.updateDraft).mock.calls[0]![2].lines![0]!;

  beforeEach(() => {
    vi.mocked(invoicesApi.updateDraft).mockReset();
    vi.mocked(invoicesApi.updateDraft).mockResolvedValue({ ok: true, data: makeDraft() });
  });

  async function openDraft(line: { quantity: number; unitPrice: number }) {
    const draft = makeDraft();
    draft.lines = [{ ...draft.lines[0]!, ...line }];
    listByProjectMock.mockResolvedValue({ ok: true, data: { data: [draft], total: 1 } });
    renderSection();
    await screen.findByTestId('invoice-form');
  }

  async function retype(input: HTMLElement, text: string) {
    await userEvent.clear(input);
    await userEvent.type(input, text);
  }

  it('AC-821: sends and totals what was typed in German notation', async () => {
    await openDraft({ quantity: 1, unitPrice: 1500 });
    await retype(quantity(), '1.000');
    await retype(unitPrice(), '1.250,50');
    expect(screen.getByTestId('invoice-totals-net')).toHaveTextContent('1.250.500,00');

    await save();
    await waitFor(() => expect(invoicesApi.updateDraft).toHaveBeenCalledTimes(1));
    expect(sentLine()).toMatchObject({ quantity: 1000, unitPrice: 1250.5 });
  });

  // Three decimals: with a decimal point, the pre-fill would read as thousands.
  it('AC-821: saving an untouched draft sends its stored numbers', async () => {
    await openDraft({ quantity: 1.125, unitPrice: 2.375 });
    await save();
    await waitFor(() => expect(invoicesApi.updateDraft).toHaveBeenCalledTimes(1));
    expect(sentLine()).toMatchObject({ quantity: 1.125, unitPrice: 2.375 });
  });

  it.each([
    { field: 'quantity', input: quantity, other: unitPrice },
    { field: 'unit price', input: unitPrice, other: quantity },
  ])('AC-822: marks a $field that is no number and does not save', async ({ input, other }) => {
    await openDraft({ quantity: 2, unitPrice: 1500 });
    await retype(input(), '12abc');

    expect(input()).toHaveAttribute('aria-invalid', 'true');
    expect(input()).toHaveAccessibleDescription(STRINGS.errors.invalidNumber);
    expect(other()).not.toHaveAttribute('aria-invalid');
    expect(screen.getByTestId('invoice-totals-net')).toHaveTextContent('—');
    await save();
    expect(invoicesApi.updateDraft).not.toHaveBeenCalled();

    await retype(input(), '12');
    expect(input()).not.toHaveAttribute('aria-invalid');
    await save();
    await waitFor(() => expect(invoicesApi.updateDraft).toHaveBeenCalledTimes(1));
  });

  // Without a description or price the form leaves a line out of the save.
  it('AC-822: a line without a description does not lose its unreadable price silently', async () => {
    await openDraft({ quantity: 1, unitPrice: 1500 });
    await userEvent.click(screen.getByRole('button', { name: STRINGS.invoices.formAddLine }));
    await userEvent.type(screen.getByTestId('invoice-line-unit-price-input-1'), '12abc');
    await save();
    expect(invoicesApi.updateDraft).not.toHaveBeenCalled();
  });

  it('AC-822: an empty price counts as 0', async () => {
    await openDraft({ quantity: 1, unitPrice: 1500 });
    await userEvent.click(screen.getByRole('button', { name: STRINGS.invoices.formAddLine }));
    await userEvent.type(screen.getByTestId('invoice-line-description-input-1'), 'Kulanz');
    await save();
    await waitFor(() => expect(invoicesApi.updateDraft).toHaveBeenCalledTimes(1));
    const sent = vi.mocked(invoicesApi.updateDraft).mock.calls[0]![2].lines!;
    expect(sent[1]).toMatchObject({ description: 'Kulanz', unitPrice: 0 });
  });
});

describe('AC-949: InvoiceSection — typing into a quantity or price replaces it', () => {
  it.each([
    ['quantity', 'invoice-line-quantity-input', '1'],
    ['price', 'invoice-line-unit-price-input', '1500'],
  ])('the %s', async (_, testId, stored) => {
    renderSection();
    const input = await screen.findByTestId(testId);
    expect(input).toHaveValue(stored);
    await userEvent.click(input);
    await userEvent.keyboard('2');
    expect(input).toHaveValue('2');
    // A click into the field the user is in places the cursor.
    await userEvent.click(input);
    await userEvent.keyboard('5');
    expect(input).toHaveValue('25');
    // Leaving the window and coming back blurs and focuses the field, which
    // stays the active element.
    fireEvent.blur(input);
    fireEvent.focus(input);
    await userEvent.keyboard('0');
    expect(input).toHaveValue('250');
  });

  it('only the part marked by dragging into the field', async () => {
    renderSection();
    const target = await screen.findByTestId('invoice-line-unit-price-input');
    await userEvent.pointer([
      { keys: '[MouseLeft>]', target, offset: 1 },
      { target, offset: 3 },
      { keys: '[/MouseLeft]' },
    ]);
    await userEvent.keyboard('9');
    expect(target).toHaveValue('190');
  });

  // The next key of a phone's keyboard moves the focus without click or Tab.
  it('also when only the focus moves there', async () => {
    renderSection();
    const input = await screen.findByTestId('invoice-line-quantity-input');
    act(() => input.focus());
    await userEvent.keyboard('2');
    expect(input).toHaveValue('2');
  });
});

describe('InvoiceSection — recipient', () => {
  const ustIdInput = () => screen.getByTestId('invoice-recipient-ustid-input');

  async function fillUsableLine() {
    await userEvent.type(screen.getByTestId('invoice-line-description-input'), 'Anstrich');
    await userEvent.type(screen.getByTestId('invoice-line-unit-price-input'), '100');
  }

  async function openNewDraft() {
    useProjectStore.setState({
      projects: [makeProject({ customer: { ...CUSTOMER, ustId: 'DE123456789' } })],
    });
    listByProjectMock.mockResolvedValue({ ok: true, data: { data: [], total: 0 } });
    vi.mocked(invoicesApi.createDraft).mockReset();
    vi.mocked(invoicesApi.createDraft).mockResolvedValue({ ok: true, data: makeDraft() });
    renderSection({ search: '' });
    await userEvent.click(await screen.findByTestId('invoice-draft-create'));
    await screen.findByTestId('invoice-form');
  }

  const sentRecipient = () => vi.mocked(invoicesApi.createDraft).mock.calls[0]![1].recipient;

  it("AC-523: a new draft shows the customer's recipient fields", async () => {
    await openNewDraft();
    const field = (label: string) => screen.getByRole('textbox', { name: label });
    expect(field(STRINGS.invoices.formRecipientName)).toHaveValue('Kunde GmbH');
    expect(field(STRINGS.invoices.formRecipientStreet)).toHaveValue('Gartenweg 2');
    expect(field(STRINGS.invoices.formRecipientZip)).toHaveValue('10117');
    expect(field(STRINGS.invoices.formRecipientCity)).toHaveValue('Berlin');
    expect(ustIdInput()).toHaveValue('DE123456789');
  });

  it('AC-523: an unchanged recipient is left to the server pre-fill', async () => {
    await openNewDraft();
    await fillUsableLine();
    await userEvent.click(screen.getByTestId('invoice-form-save'));

    await waitFor(() => expect(invoicesApi.createDraft).toHaveBeenCalledTimes(1));
    expect(sentRecipient()).toEqual({});
  });

  it('AC-523: a correction landing while the form is open is not overridden by the shown value', async () => {
    await openNewDraft();
    act(() => {
      useProjectStore.setState({
        projects: [makeProject({ customer: { ...CUSTOMER, ustId: 'DE000000001' } })],
      });
    });
    await fillUsableLine();
    await userEvent.click(screen.getByTestId('invoice-form-save'));

    await waitFor(() => expect(invoicesApi.createDraft).toHaveBeenCalledTimes(1));
    expect(sentRecipient()).toEqual({});
  });

  it('AC-523: a form opened after a customer correction shows the corrected values', async () => {
    await openNewDraft();
    await userEvent.click(screen.getByRole('button', { name: STRINGS.ui.cancel }));
    act(() => {
      useProjectStore.setState({
        projects: [makeProject({ customer: { ...CUSTOMER, ustId: 'DE000000001' } })],
      });
    });

    await userEvent.click(await screen.findByTestId('invoice-draft-create'));

    expect(await screen.findByTestId('invoice-recipient-ustid-input')).toHaveValue('DE000000001');
  });

  it('AC-523: an edited name is sent, and only the name', async () => {
    await openNewDraft();
    const name = screen.getByTestId('invoice-recipient-name-input');
    await userEvent.clear(name);
    await userEvent.type(name, 'Neu GmbH');
    await fillUsableLine();
    await userEvent.click(screen.getByTestId('invoice-form-save'));

    await waitFor(() => expect(invoicesApi.createDraft).toHaveBeenCalledTimes(1));
    expect(sentRecipient()).toEqual({ name: 'Neu GmbH' });
  });

  it('AC-523: an edited address is sent whole, and only the address', async () => {
    await openNewDraft();
    const street = screen.getByRole('textbox', { name: STRINGS.invoices.formRecipientStreet });
    await userEvent.clear(street);
    await userEvent.type(street, 'Neue Straße 5');
    await fillUsableLine();
    await userEvent.click(screen.getByTestId('invoice-form-save'));

    await waitFor(() => expect(invoicesApi.createDraft).toHaveBeenCalledTimes(1));
    expect(sentRecipient()).toEqual({
      address: { street: 'Neue Straße 5', zip: '10117', city: 'Berlin' },
    });
  });

  it('AC-523: an edited USt-IdNr. overrides the customer value on the draft', async () => {
    await openNewDraft();
    await userEvent.clear(ustIdInput());
    await userEvent.type(ustIdInput(), ' DE987654321 ');
    await fillUsableLine();
    await userEvent.click(screen.getByTestId('invoice-form-save'));

    await waitFor(() => expect(invoicesApi.createDraft).toHaveBeenCalledTimes(1));
    expect(sentRecipient()).toEqual({ ustId: 'DE987654321' });
  });

  it('AC-523: an emptied USt-IdNr. is sent as no value', async () => {
    await openNewDraft();
    await userEvent.clear(ustIdInput());
    await fillUsableLine();
    await userEvent.click(screen.getByTestId('invoice-form-save'));

    await waitFor(() => expect(invoicesApi.createDraft).toHaveBeenCalledTimes(1));
    expect(sentRecipient()).toEqual({ ustId: null });
  });

  it('AC-523: a cleared address is sent as no address', async () => {
    await openNewDraft();
    for (const label of ['Street', 'Zip', 'City'] as const) {
      await userEvent.clear(
        screen.getByRole('textbox', { name: STRINGS.invoices[`formRecipient${label}`] }),
      );
    }
    await fillUsableLine();
    await userEvent.click(screen.getByTestId('invoice-form-save'));

    await waitFor(() => expect(invoicesApi.createDraft).toHaveBeenCalledTimes(1));
    expect(sentRecipient()).toEqual({ address: null });
  });
});

describe('AC-683: InvoiceSection — tax mode of a new draft', () => {
  const taxMode = () => screen.getByTestId('invoice-tax-mode-select');
  const sent = () => vi.mocked(invoicesApi.createDraft).mock.calls[0]![1].taxMode;

  async function openNewDraft() {
    vi.mocked(invoicesApi.createDraft).mockReset();
    vi.mocked(invoicesApi.createDraft).mockResolvedValue({ ok: true, data: makeDraft() });
    renderSection({ search: '' });
    await userEvent.click(await screen.findByTestId('invoice-draft-create'));
  }
  async function save() {
    await userEvent.type(screen.getByTestId('invoice-line-description-input'), 'Anstrich');
    await userEvent.type(screen.getByTestId('invoice-line-unit-price-input'), '100');
    await userEvent.click(screen.getByTestId('invoice-form-save'));
    await waitFor(() => expect(invoicesApi.createDraft).toHaveBeenCalledTimes(1));
  }

  it("shows and sends the company profile's default", async () => {
    getProfileMock.mockResolvedValue({ ok: true, data: makeProfile('reverse_charge') });
    await openNewDraft();
    await waitFor(() => expect(taxMode()).toHaveValue('reverse_charge'));
    await save();
    expect(sent()).toBe('reverse_charge');
  });

  it("sends the user's choice instead of the default", async () => {
    getProfileMock.mockResolvedValue({ ok: true, data: makeProfile('reverse_charge') });
    await openNewDraft();
    await waitFor(() => expect(taxMode()).toHaveValue('reverse_charge'));
    await userEvent.selectOptions(taxMode(), 'standard');
    await save();
    expect(sent()).toBe('standard');
  });

  it('leaves the mode to the server while the default is unknown, and says so', async () => {
    getProfileMock.mockReturnValue(new Promise(() => {}));
    await openNewDraft();
    expect(taxMode()).toHaveDisplayValue('Standard-Steuermodus');
    expect(screen.getByTestId('invoice-totals-gross')).toHaveTextContent('—');
    await save();
    expect(sent()).toBeUndefined();
  });
});

describe('InvoiceSection — draft editor tax-rate select', () => {
  const rateOptions = () =>
    Array.from(
      (screen.getByTestId('invoice-line-tax-rate-select') as HTMLSelectElement).options,
    ).map((o) => o.value);

  function reverseChargeDraftWithZeroLine(): Invoice {
    return makeDraft({
      taxMode: 'reverse_charge',
      lines: [{ ...makeDraft().lines[0]!, taxRate: 0 }],
      totals: { perRate: [], netGrandTotal: 1500, taxGrandTotal: 0, grossGrandTotal: 1500 },
    });
  }

  it('offers 7 and 19 under Regulär', async () => {
    renderSection();
    await screen.findByTestId('invoice-form');
    expect(rateOptions()).toEqual(['7', '19']);
  });

  it('offers 0, 7 and 19 under Reverse-Charge', async () => {
    listByProjectMock.mockResolvedValue({
      ok: true,
      data: { data: [reverseChargeDraftWithZeroLine()], total: 1 },
    });
    renderSection();
    await screen.findByTestId('invoice-form');
    expect(rateOptions()).toEqual(['0', '7', '19']);
  });

  // A rate changed behind the user's back would bill the wrong VAT.
  it('AC-684: switching to Regulär does not change the rate of a 0 % line', async () => {
    listByProjectMock.mockResolvedValue({
      ok: true,
      data: { data: [reverseChargeDraftWithZeroLine()], total: 1 },
    });
    renderSection();
    await screen.findByTestId('invoice-form');
    await userEvent.selectOptions(screen.getByTestId('invoice-tax-mode-select'), 'standard');
    expect(screen.getByTestId('invoice-line-tax-rate-select')).toHaveValue('0');
  });
});

describe('InvoiceSection — AC-729: the issue / discard confirmation acts on the version it opened on', () => {
  const STALE = 'Inzwischen geändert. Die aktuelle Fassung wurde geladen – bitte erneut versuchen.';
  // The draft another session repriced while the dialog was open:
  // 1 × 2.000,00 net + 19 % = 2.380,00 gross (v1: 1.785,00).
  const repriced = makeDraft({
    version: 2,
    lines: [{ ...makeDraft().lines[0]!, unitPrice: 2000, lineTotal: 2000 }],
    totals: {
      perRate: [{ taxRate: 19, netSubtotal: 2000, taxAmount: 380 }],
      netGrandTotal: 2000,
      taxGrandTotal: 380,
      grossGrandTotal: 2380,
    },
  });
  const conflict = {
    ok: false as const,
    error: { code: 'VERSION_CONFLICT', message: STALE },
    category: 'server_error' as const,
    sessionExpired: false,
  };

  it.each([
    { name: 'Ausstellen', button: 'invoice-issue-button', api: 'issue' },
    { name: 'Verwerfen', button: 'invoice-draft-delete', api: 'deleteDraft' },
  ] as const)('$name', async ({ button, api }) => {
    const send = vi.mocked(invoicesApi[api]);
    send.mockReset();
    send.mockResolvedValue(conflict);
    renderSection({ search: '' });
    const row = await screen.findByTestId('invoice-row-draft-1');

    await userEvent.click(within(row).getByTestId(button));
    const dialog = screen.getByTestId('confirm-dialog');
    expect(dialog).toHaveTextContent(/1\.785,00/);

    // A live refresh lands behind the open dialog.
    listByProjectMock.mockResolvedValue({ ok: true, data: { data: [repriced], total: 1 } });
    await act(() => useInvoiceStore.getState().fetchByProject('proj-abc'));
    expect(row).toHaveTextContent(/2\.380,00/);
    expect(dialog).toHaveTextContent(/1\.785,00/);
    expect(dialog).not.toHaveTextContent(/2\.380,00/);

    await userEvent.click(screen.getByTestId('confirm-ok'));
    expect(send).toHaveBeenCalledExactlyOnceWith('draft-1', 1);
    expect(await screen.findByRole('alert')).toHaveTextContent(STALE);
  });
});

describe('InvoiceSection — AC-728: the issue / discard confirmation previews the draft', () => {
  const draft = makeDraft({
    recipient: {
      name: 'Kunde GmbH',
      address: { street: 'Gartenweg 2', zip: '10117', city: 'Berlin' },
      ustId: 'DE987654321',
    },
    lines: [
      {
        description: 'Anstrich',
        quantity: 1.125,
        unit: 'm²',
        unitPrice: 800,
        lineTotal: 900,
        taxRate: 19,
      },
      {
        description: 'Material',
        quantity: 2,
        unit: 'Eimer',
        unitPrice: 50,
        lineTotal: 100,
        taxRate: 7,
      },
    ],
    totals: {
      perRate: [
        { taxRate: 7, netSubtotal: 100, taxAmount: 7 },
        { taxRate: 19, netSubtotal: 900, taxAmount: 171 },
      ],
      netGrandTotal: 1000,
      taxGrandTotal: 178,
      grossGrandTotal: 1178,
    },
  });

  it.each([
    { name: 'Ausstellen', button: 'invoice-issue-button' },
    { name: 'Verwerfen', button: 'invoice-draft-delete' },
  ])('$name', async ({ button }) => {
    listByProjectMock.mockResolvedValue({ ok: true, data: { data: [draft], total: 1 } });
    renderSection({ search: '' });
    await userEvent.click(await screen.findByTestId(button));

    const preview = within(screen.getByTestId('confirm-dialog')).getByTestId(
      'invoice-draft-preview',
    );
    for (const text of [
      'Kunde GmbH',
      'Gartenweg 2, 10117 Berlin',
      'DE987654321',
      '10.04.2026',
      STRINGS.companyProfile.taxModeStandard,
      '1,125 m² Anstrich',
      '900,00',
      '2 Eimer Material',
      '100,00',
      '1.000,00',
      '7,00',
      '171,00',
      '1.178,00',
    ]) {
      expect(preview).toHaveTextContent(text);
    }
  });

  it('names Reverse-Charge', async () => {
    listByProjectMock.mockResolvedValue({
      ok: true,
      data: { data: [{ ...draft, taxMode: 'reverse_charge' }], total: 1 },
    });
    renderSection({ search: '' });
    await userEvent.click(await screen.findByTestId('invoice-issue-button'));
    const preview = screen.getByTestId('invoice-draft-preview');
    expect(preview).toHaveTextContent(STRINGS.companyProfile.taxModeReverseCharge);
    expect(preview).not.toHaveTextContent(STRINGS.companyProfile.taxModeStandard);
  });
});

describe('AC-837: InvoiceSection — a refused issue names the missing fields', () => {
  async function issueRefused(
    code: string,
    category: 'validation' | 'server_error',
    missingFields: string[],
  ) {
    vi.mocked(invoicesApi.issue).mockReset();
    vi.mocked(invoicesApi.issue).mockResolvedValue({
      ok: false,
      error: { code, message: STRINGS.errors.invalidInput },
      category,
      sessionExpired: false,
      details: { missingFields },
    });
    renderSection({ search: '' });
    await userEvent.click(await screen.findByTestId('invoice-issue-button'));
    await userEvent.click(screen.getByTestId('confirm-ok'));
  }

  // The paths are those of AC-697's server test.
  it("the draft's", async () => {
    await issueRefused('VALIDATION_ERROR', 'validation', [
      'lines',
      'performanceDate',
      'recipient.name',
      'recipient.address.street',
      'recipient.address.zip',
      'recipient.address.city',
      'recipient.ustId',
    ]);
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Im Entwurf fehlt: Positionen, Leistungsdatum, Name (Empfänger), Straße (Empfänger), ' +
        'PLZ (Empfänger), Ort (Empfänger), USt-IdNr. (Empfänger).',
    );
    expect(screen.queryByTestId('invoice-company-profile-required-banner')).toBeNull();
  });

  // The paths are those of AC-698's server test; the client files every code it
  // does not know as `server_error`.
  it("the company profile's, with a link to its form", async () => {
    await issueRefused('COMPANY_PROFILE_REQUIRED', 'server_error', [
      'companyName',
      'address.street',
      'address.zip',
      'address.city',
      'taxId',
      'ustId',
    ]);
    const banner = await screen.findByTestId('invoice-company-profile-required-banner');
    expect(banner).toHaveTextContent('Firmenname, Straße, PLZ, Ort, Steuernummer, USt-IdNr.');
    expect(within(banner).getByRole('link')).toHaveAttribute('href', '/rechnungen');
  });
});

describe('AC-948: InvoiceSection — `Ausstellen` checks the draft before the question', () => {
  async function clickIssue(...drafts: Invoice[]) {
    vi.mocked(invoicesApi.issue).mockReset();
    listByProjectMock.mockResolvedValue({
      ok: true,
      data: { data: drafts, total: drafts.length },
    });
    renderSection({ search: '' });
    const row = await screen.findByTestId('invoice-row-draft-1');
    await userEvent.click(within(row).getByTestId('invoice-issue-button'));
    return row;
  }

  it('names what the draft lacks at that draft, and asks nothing', async () => {
    const row = await clickIssue(
      makeDraft({ id: 'draft-0' }),
      makeDraft({
        performanceDate: null,
        recipient: {
          name: 'Kunde GmbH',
          address: { street: 'Gartenweg 2', zip: '', city: 'Berlin' },
          ustId: null,
        },
      }),
    );
    expect(within(row).getByRole('alert')).toHaveTextContent(
      'Im Entwurf fehlt: Leistungsdatum, PLZ (Empfänger).',
    );
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(screen.queryByTestId('confirm-dialog')).toBeNull();
    expect(invoicesApi.issue).not.toHaveBeenCalled();
  });

  it.each<[string, Invoice[]]>([
    ['completed', [makeDraft({ version: 2 })]],
    ['issued', [makeDraft({ version: 3, status: 'issued', number: 'RE-2026-0001' })]],
    ['discarded', []],
  ])('names nothing any more once the draft was %s elsewhere', async (_, data) => {
    await clickIssue(makeDraft({ performanceDate: null }));
    expect(screen.getByRole('alert')).toBeVisible();
    act(() => useInvoiceStore.setState({ byProject: { 'proj-abc': data } }));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('asks for an Abschlagsrechnung without a date, which it does not need', async () => {
    await clickIssue(makeDraft({ type: 'abschlag', performanceDate: null }));
    expect(screen.getByTestId('confirm-dialog')).toBeVisible();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('AC-755: InvoiceSection — a refusal after the question', () => {
  it('shows although the draft was discarded elsewhere meanwhile', async () => {
    vi.mocked(invoicesApi.issue).mockResolvedValue({
      ok: false,
      error: { code: 'NOT_FOUND', message: 'Rechnung nicht gefunden.' },
      category: 'not_found',
      sessionExpired: false,
    });
    renderSection({ search: '' });
    await userEvent.click(await screen.findByTestId('invoice-issue-button'));
    act(() => useInvoiceStore.setState({ byProject: { 'proj-abc': [] } }));
    await userEvent.click(screen.getByTestId('confirm-ok'));
    expect(await screen.findByRole('alert')).toHaveTextContent('Rechnung nicht gefunden.');
  });

  it('goes away when the user opens the draft to correct it', async () => {
    vi.mocked(invoicesApi.issue).mockResolvedValue({
      ok: false,
      error: { code: 'VALIDATION_ERROR', message: 'Der Rechnungsbetrag liegt unter 0 €.' },
      category: 'validation',
      sessionExpired: false,
    });
    renderSection({ search: '' });
    await userEvent.click(await screen.findByTestId('invoice-issue-button'));
    await userEvent.click(screen.getByTestId('confirm-ok'));
    expect(await screen.findByRole('alert')).toBeVisible();
    await userEvent.click(screen.getByTestId('invoice-draft-edit'));
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('AC-720: InvoiceSection — a live refresh keeps an open dialog with its input', () => {
  /** Checks while the refresh is in flight and after its answer. */
  async function duringAndAfterRefresh(data: Invoice[], check: () => void) {
    const refresh = deferred<InvoiceListResult>();
    listByProjectMock.mockReturnValueOnce(refresh.promise);
    act(() => void useInvoiceStore.getState().fetchByProject('proj-abc'));
    check();
    await act(async () => refresh.resolve({ ok: true, data: { data, total: data.length } }));
    check();
  }

  it('the draft form', async () => {
    renderSection();
    const price = await screen.findByTestId('invoice-line-unit-price-input');
    await userEvent.clear(price);
    await userEvent.type(price, '250');
    await duringAndAfterRefresh([makeDraft({ version: 2 }), makeDraft({ id: 'draft-2' })], () =>
      expect(screen.getByTestId('invoice-line-unit-price-input')).toHaveValue('250'),
    );
  });

  it.each([
    ['issued', [makeDraft({ status: 'issued', number: 'RE-2026-0001', version: 2 })]],
    ['discarded', []],
  ])(
    'the draft form opened from the invoice list, its draft %s elsewhere (#1458)',
    async (_, data) => {
      renderSection({ search: '?editDraft=draft-1' });
      const price = await screen.findByTestId('invoice-line-unit-price-input');
      await userEvent.clear(price);
      await userEvent.type(price, '250');
      await duringAndAfterRefresh(data, () =>
        expect(screen.getByTestId('invoice-line-unit-price-input')).toHaveValue('250'),
      );
    },
  );

  it('the Storno dialog', async () => {
    const issued = makeDraft({ id: 'inv-1', status: 'issued', number: 'RE-2026-0001' });
    listByProjectMock.mockResolvedValue({ ok: true, data: { data: [issued], total: 1 } });
    renderSection({ search: '' });
    await userEvent.click(await screen.findByTestId('invoice-cancel-button'));
    await userEvent.type(screen.getByTestId('invoice-cancel-reason-input'), 'Falscher Betrag');
    await duringAndAfterRefresh([issued, makeDraft({ id: 'draft-2' })], () =>
      expect(screen.getByTestId('invoice-cancel-reason-input')).toHaveValue('Falscher Betrag'),
    );
  });
});

describe('AC-757: InvoiceSection — a dialog is locked while its request is in flight', () => {
  it('locks the draft form while the create is in flight', async () => {
    const create = deferred<ApiResult<Invoice>>();
    listByProjectMock.mockResolvedValue({ ok: true, data: { data: [], total: 0 } });
    vi.mocked(invoicesApi.createDraft).mockReset();
    vi.mocked(invoicesApi.createDraft).mockReturnValue(create.promise);
    renderSection({ search: '' });
    await userEvent.click(await screen.findByTestId('invoice-draft-create'));
    await userEvent.type(await screen.findByTestId('invoice-line-description-input'), 'Anstrich');
    await userEvent.type(screen.getByTestId('invoice-line-unit-price-input'), '100');
    // A second line enables the per-line remove buttons.
    await userEvent.click(screen.getByRole('button', { name: STRINGS.invoices.formAddLine }));
    await userEvent.click(screen.getByTestId('invoice-form-save'));
    await waitFor(() => expect(invoicesApi.createDraft).toHaveBeenCalledTimes(1));

    await expectDialogLocked(screen.getByTestId('invoice-form'));

    await act(async () => create.resolve({ ok: true, data: makeDraft() }));
  });

  it('locks the cancel dialog while the cancel is in flight', async () => {
    const cancel = deferred<ApiResult<InvoiceCancelResult>>();
    const issued = makeDraft({ id: 'inv-1', status: 'issued', number: 'RE-2026-0001' });
    listByProjectMock.mockResolvedValue({ ok: true, data: { data: [issued], total: 1 } });
    vi.mocked(invoicesApi.cancel).mockReset();
    vi.mocked(invoicesApi.cancel).mockReturnValue(cancel.promise);
    renderSection({ search: '' });
    await userEvent.click(await screen.findByTestId('invoice-cancel-button'));
    await userEvent.type(screen.getByTestId('invoice-cancel-reason-input'), 'Falscher Betrag');
    await userEvent.click(screen.getByTestId('invoice-cancel-confirm'));
    await waitFor(() => expect(invoicesApi.cancel).toHaveBeenCalledTimes(1));

    await expectDialogLocked(screen.getByTestId('invoice-cancel-dialog'));

    await act(async () => cancel.resolve({ ok: true, data: { original: issued, storno: issued } }));
  });
});

describe('InvoiceSection — Storno reason', () => {
  const first = makeDraft({ id: 'inv-1', status: 'issued', number: 'RE-2026-0001' });
  const second = makeDraft({ id: 'inv-2', status: 'issued', number: 'RE-2026-0002' });
  const reason = () => screen.getByTestId('invoice-cancel-reason-input');
  const openStorno = async (id: string) =>
    userEvent.click(
      within(await screen.findByTestId(`invoice-row-${id}`)).getByTestId('invoice-cancel-button'),
    );

  it.each([
    {
      how: 'Escape (AC-877)',
      close: async () => {
        await userEvent.keyboard('{Escape}');
        await act(async () => useConfirmStore.getState().resolve(true));
      },
    },
    {
      how: 'a completed Storno (#1153)',
      close: () => userEvent.click(screen.getByTestId('invoice-cancel-confirm')),
    },
  ])('starts empty for the next invoice after $how', async ({ close }) => {
    listByProjectMock.mockResolvedValue({ ok: true, data: { data: [first, second], total: 2 } });
    vi.mocked(invoicesApi.cancel).mockReset();
    vi.mocked(invoicesApi.cancel).mockResolvedValue({
      ok: true,
      data: { original: first, storno: first },
    });
    renderSection({ search: '' });

    await openStorno('inv-1');
    await userEvent.type(reason(), 'Falscher Betrag');
    await close();
    await waitFor(() => expect(screen.queryByTestId('invoice-cancel-dialog')).toBeNull());

    await openStorno('inv-2');
    expect(reason()).toHaveValue('');
  });

  it.each(['', '   '])('AC-707: a Storno with the reason "%s" is not sent', async (text) => {
    listByProjectMock.mockResolvedValue({ ok: true, data: { data: [first], total: 1 } });
    vi.mocked(invoicesApi.cancel).mockReset();
    renderSection({ search: '' });
    await openStorno('inv-1');
    if (text) await userEvent.type(reason(), text);
    await userEvent.click(screen.getByTestId('invoice-cancel-confirm'));

    const dialog = screen.getByTestId('invoice-cancel-dialog');
    expect(within(dialog).getByRole('alert')).toHaveTextContent(
      STRINGS.invoices.cancelReasonRequired,
    );
    expect(invoicesApi.cancel).not.toHaveBeenCalled();
  });

  // The server accepts a Storno without a reason, so a lost one goes unnoticed.
  it('AC-703: sends the typed reason', async () => {
    listByProjectMock.mockResolvedValue({ ok: true, data: { data: [first], total: 1 } });
    vi.mocked(invoicesApi.cancel).mockReset();
    vi.mocked(invoicesApi.cancel).mockResolvedValue({
      ok: true,
      data: { original: first, storno: first },
    });
    renderSection({ search: '' });
    await openStorno('inv-1');
    await userEvent.type(reason(), 'Falscher Betrag');
    await userEvent.click(screen.getByTestId('invoice-cancel-confirm'));
    expect(invoicesApi.cancel).toHaveBeenCalledExactlyOnceWith('inv-1', 'Falscher Betrag');
  });
});

describe('InvoiceSection — retrying a new draft', () => {
  const CONFLICT = 'Diese Anfrage-ID wurde bereits mit abweichenden Daten verwendet.';

  async function openNewDraftWithLine() {
    renderSection({ search: '' });
    await userEvent.click(await screen.findByTestId('invoice-draft-create'));
    await userEvent.type(await screen.findByTestId('invoice-line-description-input'), 'Anstrich');
    await userEvent.type(screen.getByTestId('invoice-line-unit-price-input'), '100');
  }

  // ARCHITECTURE.md: a create form holds its id for its lifetime.
  it('a retry from the same form sends the same id', async () => {
    listByProjectMock.mockResolvedValue({ ok: true, data: { data: [], total: 0 } });
    vi.mocked(invoicesApi.createDraft).mockReset();
    vi.mocked(invoicesApi.createDraft)
      .mockResolvedValueOnce({
        ok: false,
        error: { code: 'NETWORK_ERROR', message: 'Netzwerkfehler' },
        category: 'network',
        sessionExpired: false,
      })
      .mockResolvedValueOnce({ ok: true, data: makeDraft() });

    await openNewDraftWithLine();
    await userEvent.click(screen.getByTestId('invoice-form-save'));
    await waitFor(() => expect(invoicesApi.createDraft).toHaveBeenCalledTimes(1));
    await userEvent.click(screen.getByTestId('invoice-form-save'));
    await waitFor(() => expect(invoicesApi.createDraft).toHaveBeenCalledTimes(2));

    const [first, second] = vi.mocked(invoicesApi.createDraft).mock.calls.map((c) => c[1].id);
    expect(first).toBeTruthy();
    expect(second).toBe(first);
  });

  it('AC-762, AC-755: a create refused as an idempotency conflict closes the form and shows the current invoices with the message', async () => {
    listByProjectMock.mockResolvedValue({ ok: true, data: { data: [], total: 0 } });
    vi.mocked(invoicesApi.createDraft).mockReset();
    vi.mocked(invoicesApi.createDraft).mockResolvedValue({
      ok: false,
      error: { code: 'IDEMPOTENCY_CONFLICT', message: CONFLICT },
      category: 'server_error',
      sessionExpired: false,
    });
    await openNewDraftWithLine();
    // The stored draft appears only through the refresh after the conflict.
    listByProjectMock.mockResolvedValue({ ok: true, data: { data: [makeDraft()], total: 1 } });
    await userEvent.click(screen.getByTestId('invoice-form-save'));

    expect(await screen.findByTestId('invoice-row-draft-1')).toBeInTheDocument();
    expect(screen.queryByTestId('invoice-form')).not.toBeInTheDocument();
    expect(screen.getByText(CONFLICT)).toBeInTheDocument();
  });
});

describe('InvoiceSection — a draft changed elsewhere while its form is open', () => {
  type Line = Invoice['lines'][number];
  const line = (description: string, unitPrice: number, overrides: Partial<Line> = {}) =>
    ({ description, quantity: 1, unit: 'm²', unitPrice, taxRate: 19, ...overrides }) as Line;
  /** Billed 1,190 gross; the draft deducts what was received on it. */
  const ABSCHLAG = makeDraft({
    id: 'a-1',
    number: 'RE-2026-0001',
    type: 'abschlag',
    status: 'issued',
    issueDate: '2026-02-01',
    totals: {
      perRate: [{ taxRate: 19, netSubtotal: 1000, taxAmount: 190 }],
      netGrandTotal: 1000,
      taxGrandTotal: 190,
      grossGrandTotal: 1190,
    },
  });
  const received = (gross: number, net: number): Invoice['deductions'] => [
    {
      invoiceId: 'a-1',
      number: 'RE-2026-0001',
      issueDate: '2026-02-01',
      cancelled: false,
      received: gross,
      perRate: [{ taxRate: 19, net }],
    },
  ];
  const OPENED = makeDraft({
    version: 1,
    lines: [line('Anstrich', 100)],
    deductions: received(1190, 1000),
  });
  const THEIRS = makeDraft({
    version: 2,
    taxMode: 'reverse_charge',
    performanceDate: '2026-02-03',
    recipient: {
      name: 'Neue GmbH',
      address: { street: 'Neue Str. 2', zip: '50667', city: 'Köln' },
      ustId: 'DE222222222',
    },
    lines: [line('Lack', 200.5, { quantity: 7, unit: 'Stück' }), line('Grundierung', 5)],
    deductions: received(900, 756.3),
  });
  const REFUSED = { ok: false as const, category: 'server_error' as const, sessionExpired: false };
  const name = () => screen.getByTestId('invoice-recipient-name-input');
  const date = () => screen.getByTestId('invoice-performance-date-input');
  const taxMode = () => screen.getByTestId('invoice-tax-mode-select');
  const amount = () => screen.getByRole('textbox', { name: 'Erhalten (€ brutto)' });
  const enter = (input: HTMLElement, value: string) =>
    fireEvent.change(input, { target: { value } });
  const save = () => userEvent.click(screen.getByTestId('invoice-form-save'));
  const sent = () => vi.mocked(invoicesApi.updateDraft).mock.calls;

  /** Opens the draft; the first save is refused as stale, `theirs` being stored. */
  async function openStale(theirs: Invoice, opened = OPENED, abschlaege = [ABSCHLAG]) {
    const project = (draft: Invoice) => ({
      ok: true as const,
      data: { data: [draft, ...abschlaege], total: 1 + abschlaege.length },
    });
    listByProjectMock.mockResolvedValue(project(opened));
    vi.mocked(invoicesApi.updateDraft)
      .mockReset()
      .mockResolvedValue({ ok: true, data: theirs })
      .mockResolvedValueOnce({
        ...REFUSED,
        error: { code: 'VERSION_CONFLICT', message: 'Veraltet' },
      });
    renderSection({ search: '' });
    await userEvent.click(await screen.findByTestId('invoice-draft-edit'));
    listByProjectMock.mockResolvedValue(project(theirs));
  }

  it('AC-379: a stale save shows the message and the current values, and sends nothing more', async () => {
    await openStale(THEIRS);
    enter(name(), 'Meine GmbH');
    // A live refresh behind the open form brings the other user's change.
    await act(async () => useInvoiceStore.getState().fetchByProject('proj-abc'));
    expect(name()).toHaveValue('Meine GmbH');
    await save();

    expect(
      await screen.findByText(
        'Inzwischen geändert – Ihre Eingaben sind noch nicht gespeichert. Bitte prüfen und erneut speichern.',
      ),
    ).toBeInTheDocument();
    expect(name()).toHaveAccessibleDescription('Gespeichert: Neue GmbH');
    expect(screen.getAllByText(/^Gespeichert/)).toHaveLength(1);
    const values = [
      ...screen.getByTestId('invoice-form').querySelectorAll<HTMLInputElement>('input, select'),
    ].map((field) => field.value);
    expect(values).toEqual([
      ...['Meine GmbH', 'Neue Str. 2', '50667', 'Köln', 'DE222222222'],
      ...['Lack', '7', 'Stück', '200,5', '19'],
      ...['Grundierung', '1', 'm²', '5', '19'],
      ...['reverse_charge', '2026-02-03', '900'],
    ]);
    expect(sent().map(([, version]) => version)).toEqual([1]);

    await save();
    await waitFor(() => expect(sent()).toHaveLength(2));
    expect(sent()[1]).toEqual([
      'draft-1',
      2,
      {
        recipient: { ...THEIRS.recipient, name: 'Meine GmbH' },
        lines: THEIRS.lines,
        taxMode: 'reverse_charge',
        performanceDate: '2026-02-03',
        deductions: [{ invoiceId: 'a-1', cancelled: false, received: 900 }],
      },
    ]);
  });

  it('AC-379: keeps the whole address the user changed a part of, the stored one below', async () => {
    await openStale(THEIRS);
    enter(screen.getByLabelText(STRINGS.invoices.formRecipientStreet), 'Meine Str. 3');
    await save();

    await screen.findByText('Gespeichert: Neue Str. 2, 50667 Köln');
    const { zip, city } = OPENED.recipient.address!;
    for (const [label, value] of [
      [STRINGS.invoices.formRecipientStreet, 'Meine Str. 3'],
      [STRINGS.invoices.formRecipientZip, zip],
      [STRINGS.invoices.formRecipientCity, city],
    ] as const) {
      expect(screen.getByLabelText(label)).toHaveValue(value);
      expect(screen.getByLabelText(label)).toHaveAccessibleDescription(
        'Gespeichert: Neue Str. 2, 50667 Köln',
      );
    }
  });

  it('AC-379: keeps the lines, tax mode, date and received amount the user changed, the stored ones below', async () => {
    await openStale({ ...THEIRS, taxMode: 'standard' }, { ...OPENED, taxMode: 'standard' });
    enter(screen.getByTestId('invoice-line-unit-price-input'), '150');
    enter(taxMode(), 'reverse_charge');
    enter(date(), '2026-04-12');
    enter(amount(), '700');
    await save();

    const stored = await screen.findByTestId('invoice-stored-lines');
    expect(
      within(stored)
        .getAllByRole('listitem')
        .map((li) => li.textContent),
    ).toEqual(['7 Stück Lack · 200,50\u00a0€ · 19 %', '1 m² Grundierung · 5,00\u00a0€ · 19 %']);
    expect(within(stored).queryAllByRole('textbox')).toEqual([]);
    expect(
      screen.getByTestId('invoice-line-unit-price-input').closest('table'),
    ).toHaveAccessibleDescription(/^Gespeicherte Positionen/);
    expect(screen.getByTestId('invoice-line-unit-price-input')).toHaveValue('150');
    expect(screen.queryByTestId('invoice-line-unit-price-input-1')).not.toBeInTheDocument();
    expect(taxMode()).toHaveValue('reverse_charge');
    expect(taxMode()).not.toHaveAccessibleDescription();
    expect(date()).toHaveValue('2026-04-12');
    expect(date()).toHaveAccessibleDescription('Gespeichert: 03.02.2026');
    expect(amount()).toHaveValue('700');
    expect(amount()).toHaveAccessibleDescription(/^Gespeichert: 900/);
  });

  // Kept with it, the other amounts would undo what a colleague entered.
  it('AC-379: takes the stored received amount of an Abschlagsrechnung the user did not change', async () => {
    const other = { ...ABSCHLAG, id: 'a-2', number: 'RE-2026-0002' };
    const both = (gross: number, net: number): Invoice['deductions'] => [
      ...received(1190, 1000),
      { ...received(gross, net)[0]!, invoiceId: other.id, number: other.number },
    ];
    const opened = { ...OPENED, deductions: both(1190, 1000) };
    await openStale({ ...opened, version: 2, deductions: both(595, 500) }, opened, [
      ABSCHLAG,
      other,
    ]);
    const amounts = () => screen.getAllByRole('textbox', { name: 'Erhalten (€ brutto)' });
    enter(amounts()[0]!, '700');
    await save();

    await screen.findByText(/^Inzwischen geändert/);
    expect(amounts().map((input) => (input as HTMLInputElement).value)).toEqual(['700', '595']);
    for (const input of amounts()) expect(input).not.toHaveAccessibleDescription();
    await save();
    await waitFor(() => expect(sent()).toHaveLength(2));
    expect(sent()[1]![2].deductions).toEqual([
      { invoiceId: 'a-1', cancelled: false, received: 700 },
      { invoiceId: 'a-2', cancelled: false, received: 595 },
    ]);
  });

  // The form fills an empty date with the planned end; that date is not stored.
  it.each([
    { opened: '2026-04-10', stored: null, kept: '2026-04-12', hint: 'Gespeichert: (leer)' },
    { opened: null, stored: null, kept: '2026-04-12', hint: '' },
  ])('AC-379: date $opened, now stored $stored', async ({ opened, stored, kept, hint }) => {
    await openStale(
      { ...OPENED, performanceDate: stored, version: 2 },
      { ...OPENED, performanceDate: opened },
    );
    enter(date(), kept);
    await save();

    await screen.findByText(/^Inzwischen geändert/);
    expect(date()).toHaveValue(kept);
    expect(date()).toHaveAccessibleDescription(hint);
  });

  it.each([
    ['issued', { code: 'INVOICE_FROZEN', message: '' }, STRINGS.invoices.errorFrozen],
    ['discarded', { code: 'NOT_FOUND', message: 'Nicht gefunden.' }, 'Nicht gefunden.'],
  ])('#1508: a draft %s meanwhile keeps the input', async (_, error, message) => {
    await openStale(OPENED);
    vi.mocked(invoicesApi.updateDraft)
      .mockReset()
      .mockResolvedValue({ ...REFUSED, error });
    enter(name(), 'Meine GmbH');
    await save();

    expect(await screen.findByText(message)).toBeInTheDocument();
    expect(name()).toHaveValue('Meine GmbH');
  });

  it('#1508: archiving the project meanwhile keeps the form and its input', async () => {
    const section = (archived: boolean) => (
      <MemoryRouter>
        <InvoiceSection projectId="proj-abc" projectStatus="rechnung_faellig" archived={archived} />
      </MemoryRouter>
    );
    const { rerender } = render(section(false));
    await userEvent.click(await screen.findByTestId('invoice-draft-edit'));
    enter(name(), 'Meine GmbH');

    rerender(section(true));

    expect(name()).toHaveValue('Meine GmbH');
  });
});
