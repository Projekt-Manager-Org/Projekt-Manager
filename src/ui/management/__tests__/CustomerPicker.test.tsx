/**
 * The customer field of the Create Project form and of `Kunde ändern` (#1510).
 * The form around it: ProjectManagement.test.tsx, dialogs.test.tsx.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { useState } from 'react';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Customer } from '@/domain/types';
import { STRINGS } from '@/config/strings';

const customerListMock = vi.fn();

vi.mock('@/api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/api/client')>()),
  customerApi: { list: (...args: unknown[]) => customerListMock(...args) },
}));

const { CustomerPicker } = await import('@/ui/management/CustomerPicker');
const { useProjectManagementStore } = await import('@/state/projectManagementStore');

const customer = (name: string, address: Customer['address'] = null) =>
  ({ id: name, name, address }) as Customer;
const HUBER = customer('Huber GmbH', { street: 'Hauptstr. 1', zip: '10115', city: 'Berlin' });
const HUBERT = customer('Malerei Hubert');
const WEBER = customer('Weber KG');

function Host({ picked = null }: { picked?: Customer | null }) {
  const [selected, setSelected] = useState(picked);
  return (
    <>
      <CustomerPicker label="Kunde" selected={selected} onSelect={setSelected} />
      <output>{selected?.name ?? 'niemand'}</output>
      <button>Weiter</button>
    </>
  );
}

const field = () => screen.getByRole('combobox', { name: 'Kunde' });
const offered = () => screen.queryAllByRole('option').map((o) => o.textContent);
const picked = () => screen.getByRole('status');

beforeEach(() => {
  useProjectManagementStore.setState({ customers: [], customersError: null });
  customerListMock.mockResolvedValue({
    ok: true,
    data: { customers: [HUBER, HUBERT, WEBER], total: 3 },
  });
});

describe('CustomerPicker', () => {
  it('AC-891: offers the customers whose name contains the text, ignoring letter case', async () => {
    render(<Host picked={WEBER} />);
    await userEvent.click(field());
    expect(await screen.findAllByRole('option')).toHaveLength(3);

    await userEvent.type(field(), ' hUBER ');
    expect(offered()).toEqual([expect.stringContaining('Huber GmbH'), 'Malerei Hubert']);

    await userEvent.type(field(), 'xyz');
    expect(offered()).toEqual([]);
    expect(screen.getByText(STRINGS.ui.noResults)).toBeInTheDocument();
  });

  describe('AC-892: text without a pick is dropped', () => {
    it.each([
      { how: 'leaving the field', leave: () => userEvent.tab() },
      { how: 'a click elsewhere', leave: () => userEvent.click(screen.getByText('Weiter')) },
      { how: 'Escape', leave: () => userEvent.keyboard('{Escape}') },
      { how: 'Enter, then leaving', leave: () => userEvent.keyboard('{Enter}{Tab}') },
    ])('$how', async ({ leave }) => {
      for (const { before, shown, name } of [
        { before: null, shown: '', name: 'niemand' },
        { before: WEBER, shown: 'Weber KG', name: 'Weber KG' },
      ]) {
        const { unmount } = render(<Host picked={before} />);
        await userEvent.click(field());
        await screen.findAllByRole('option');
        await userEvent.type(field(), 'Huber GmbH');

        await leave();

        expect(field()).toHaveValue(shown);
        expect(picked()).toHaveTextContent(name);
        expect(offered()).toEqual([]);
        unmount();
      }
    });
  });

  it('AC-893: shows the address of each customer that has one', async () => {
    render(<Host />);
    await userEvent.click(field());

    const [huber, hubert] = await screen.findAllByRole('option');
    expect(within(huber!).getByText('Hauptstr. 1, 10115 Berlin')).toBeInTheDocument();
    expect(hubert).toHaveTextContent(/^Malerei Hubert$/);
  });

  it('AC-891: picks by keyboard, the arrow keys naming the option', async () => {
    render(<Host />);
    await userEvent.click(field());
    await userEvent.type(field(), 'hub');

    await userEvent.keyboard('{ArrowDown}{ArrowDown}');
    expect(field()).toHaveAttribute(
      'aria-activedescendant',
      screen.getByRole('option', { selected: true }).id,
    );
    await userEvent.keyboard('{Enter}');

    expect(picked()).toHaveTextContent('Malerei Hubert');
    expect(field()).toHaveValue('Malerei Hubert');
    expect(offered()).toEqual([]);
  });

  it('AC-872: a failed load shows its message, not an empty list', async () => {
    customerListMock.mockResolvedValue({
      ok: false,
      error: { code: 'SERVER_ERROR', message: 'Kunden nicht geladen.' },
      sessionExpired: false,
    });
    render(<Host />);
    await userEvent.click(field());

    expect(await screen.findByText('Kunden nicht geladen.')).toBeInTheDocument();
    expect(screen.queryByText(STRINGS.ui.noResults)).not.toBeInTheDocument();
  });
});
