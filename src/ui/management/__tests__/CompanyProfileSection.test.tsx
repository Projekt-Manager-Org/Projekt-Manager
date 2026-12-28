/**
 * AC-722, client half: the company-profile form opens with the stored values
 * and sends every entered one. The server reads a missing optional field as
 * empty (`company-profile.test.ts`), so only this test notices a lost one.
 *
 * AC-379: a stale save keeps the user's entries beside the current values.
 *
 * The API client is stubbed at module boundary; the real store runs.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, cleanup, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ApiResult, AuthUser, companyProfileApi } from '@/api/client';
import type { CompanyProfile } from '@/domain/invoice';
import { deferred } from '@/test/dialogInFlight';

const getMock = vi.fn<() => Promise<ApiResult<CompanyProfile>>>();
const putMock = vi.fn<typeof companyProfileApi.put>();

vi.mock('@/api/client', async (importActual) => {
  const actual = (await importActual()) as Record<string, unknown>;
  return {
    ...actual,
    companyProfileApi: {
      get: (...args: unknown[]) => getMock(...(args as Parameters<typeof getMock>)),
      put: (...args: unknown[]) => putMock(...(args as Parameters<typeof putMock>)),
    },
  };
});

const { CompanyProfileSection } = await import('@/ui/management/CompanyProfileSection');
const { useCompanyProfileStore } = await import('@/state/companyProfileStore');
const { useAuthStore } = await import('@/state/authStore');

const STORED = {
  companyName: 'Muster GmbH',
  address: { street: 'Hauptstraße 1', zip: '10115', city: 'Berlin' },
  taxId: '12/345/67890',
  ustId: 'DE123456789',
  iban: 'DE89370400440532013000',
  accentColor: '#f60',
  footerText: 'Vielen Dank.',
  defaultTaxMode: 'reverse_charge' as const,
};

const PROFILE: CompanyProfile = {
  id: 'cp-1',
  ...STORED,
  version: 3,
  updatedAt: '2026-05-25T00:00:00.000Z',
  updatedBy: null,
};

const ENTERED = {
  companyName: 'Neu GmbH',
  address: { street: 'Neuweg 2', zip: '20095', city: 'Hamburg' },
  taxId: '98/765/43210',
  ustId: 'DE987654321',
  iban: 'DE02120300000000202051',
  accentColor: '#abc',
  footerText: 'Bis bald.',
  defaultTaxMode: 'standard' as const,
};

function signIn(role: string): void {
  const user: AuthUser = {
    id: 'u-1',
    username: role,
    displayName: role,
    roles: [role],
    email: null,
    themePreference: 'system',
    pushMuted: false,
  };
  useAuthStore.setState({ authUser: user, authError: null, sessionChecked: true });
}

async function renderForm(): Promise<void> {
  render(<CompanyProfileSection />);
  await screen.findByTestId('company-profile-form');
}

beforeEach(() => {
  getMock.mockReset().mockResolvedValue({ ok: true, data: PROFILE });
  putMock.mockReset();
  useCompanyProfileStore.setState({ data: null, fetchError: null, saveError: null });
  signIn('owner');
});

afterEach(() => {
  cleanup();
  useAuthStore.setState({ authUser: null, authError: null, sessionChecked: true });
});

const save = () => userEvent.click(screen.getByTestId('company-profile-save'));

describe('AC-722: CompanyProfileSection — saves what was entered', () => {
  it('every field', async () => {
    putMock.mockResolvedValue({ ok: true, data: { ...PROFILE, ...ENTERED, version: 4 } });
    await renderForm();
    const { address, defaultTaxMode, ...fields } = ENTERED;
    for (const [key, value] of Object.entries({ ...fields, ...address })) {
      const input = screen.getByTestId(`company-profile-${key}-input`);
      await userEvent.clear(input);
      await userEvent.type(input, value);
    }
    await userEvent.selectOptions(
      screen.getByTestId('company-profile-defaultTaxMode-select'),
      defaultTaxMode,
    );
    await save();
    expect(putMock).toHaveBeenCalledExactlyOnceWith(3, ENTERED);
  });

  it('an untouched form keeps every stored value, also in a second save', async () => {
    putMock.mockResolvedValue({ ok: true, data: { ...PROFILE, version: 4 } });
    await renderForm();
    await save();
    expect(putMock).toHaveBeenLastCalledWith(3, STORED);
    await save();
    expect(putMock).toHaveBeenLastCalledWith(4, STORED);
  });
});

describe('CompanyProfileSection — changed elsewhere while the form is open', () => {
  const input = (key: string) => screen.getByTestId(`company-profile-${key}-input`);
  const taxMode = () => screen.getByTestId('company-profile-defaultTaxMode-select');
  const THEIRS: CompanyProfile = {
    ...PROFILE,
    companyName: 'Andere GmbH',
    taxId: '11/111/11111',
    defaultTaxMode: 'standard',
    version: 4,
  };
  const sentVersions = () => putMock.mock.calls.map(([version]) => version);

  it('AC-379: a stale save keeps what the user changed, shows what else changed, and sends nothing more', async () => {
    putMock.mockResolvedValue({
      ok: false,
      error: { code: 'VERSION_CONFLICT', message: 'Veraltet' },
      category: 'server_error',
      sessionExpired: false,
    });
    await renderForm();
    getMock.mockResolvedValue({ ok: true, data: THEIRS });
    await userEvent.type(input('companyName'), ' & Co.');
    await userEvent.type(input('iban'), '99');
    await save();

    expect(
      await screen.findByText(
        'Inzwischen geändert – Ihre Eingaben sind noch nicht gespeichert. Bitte prüfen und erneut speichern.',
      ),
    ).toBeInTheDocument();
    expect(input('companyName')).toHaveValue('Muster GmbH & Co.');
    expect(input('companyName')).toHaveAccessibleDescription('Gespeichert: Andere GmbH');
    expect(input('iban')).toHaveValue(`${STORED.iban}99`);
    expect(input('taxId')).toHaveValue('11/111/11111');
    expect(taxMode()).toHaveValue('standard');
    expect(screen.getAllByText(/^Gespeichert:/)).toHaveLength(1);
    expect(sentVersions()).toEqual([3]);

    await save();
    expect(sentVersions()).toEqual([3, 4]);
  });

  it('AC-379: keeps the whole address the user changed a part of, the stored one below', async () => {
    useCompanyProfileStore.setState({ data: PROFILE });
    const load = deferred<ApiResult<CompanyProfile>>();
    getMock.mockReturnValue(load.promise);
    await renderForm();
    await userEvent.type(input('city'), ' Mitte');
    const address = { street: 'Lindenweg 5', zip: '20095', city: 'Hamburg' };

    await act(async () => load.resolve({ ok: true, data: { ...THEIRS, address } }));

    const { street, zip, city } = STORED.address;
    for (const [key, value] of Object.entries({ street, zip, city: `${city} Mitte` })) {
      expect(input(key)).toHaveValue(value);
      expect(input(key)).toHaveAccessibleDescription('Gespeichert: Lindenweg 5, 20095 Hamburg');
    }
    expect(screen.getAllByText(/^Gespeichert:/)).toHaveLength(1);
  });

  // The form opens with the profile of an earlier visit while it loads again.
  it('AC-379: a newer profile that loads while the user types keeps the input', async () => {
    useCompanyProfileStore.setState({ data: PROFILE });
    const load = deferred<ApiResult<CompanyProfile>>();
    getMock.mockReturnValue(load.promise);
    await renderForm();
    await userEvent.type(input('companyName'), ' & Co.');

    await act(async () => load.resolve({ ok: true, data: THEIRS }));

    expect(input('companyName')).toHaveValue('Muster GmbH & Co.');
    expect(input('companyName')).toHaveAccessibleDescription('Gespeichert: Andere GmbH');
    expect(input('taxId')).toHaveValue('11/111/11111');
  });

  it('#1508: shows the values as stored after its own save', async () => {
    putMock.mockResolvedValue({ ok: true, data: { ...PROFILE, companyName: 'Neu', version: 4 } });
    await renderForm();
    await userEvent.clear(input('companyName'));
    await userEvent.type(input('companyName'), ' Neu ');
    await save();

    await waitFor(() => expect(input('companyName')).toHaveValue('Neu'));
    expect(screen.queryByText(/^Gespeichert:/)).not.toBeInTheDocument();
  });
});
