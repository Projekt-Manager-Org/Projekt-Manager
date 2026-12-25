/**
 * AC-722, client half: the company-profile form opens with the stored values
 * and sends every entered one. The server reads a missing optional field as
 * empty (`company-profile.test.ts`), so only this test notices a lost one.
 *
 * AC-379: a stale save shows the current values.
 *
 * The API client is stubbed at module boundary; the real store runs.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ApiResult, AuthUser, companyProfileApi } from '@/api/client';
import type { CompanyProfile } from '@/domain/invoice';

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

it('AC-379: a stale save shows the message and the current values, and sends nothing more', async () => {
  putMock.mockResolvedValue({
    ok: false,
    error: { code: 'VERSION_CONFLICT', message: 'Inzwischen geändert.' },
    category: 'server_error',
    sessionExpired: false,
  });
  await renderForm();
  getMock.mockResolvedValue({
    ok: true,
    data: { ...PROFILE, companyName: 'Andere GmbH', version: 4 },
  });
  await userEvent.type(screen.getByTestId('company-profile-companyName-input'), ' & Co.');
  await save();

  expect(await screen.findByText('Inzwischen geändert.')).toBeInTheDocument();
  expect(screen.getByTestId('company-profile-companyName-input')).toHaveValue('Andere GmbH');
  expect(putMock.mock.calls.map(([version]) => version)).toEqual([3]);

  await save();
  expect(putMock.mock.calls.map(([version]) => version)).toEqual([3, 4]);
});
