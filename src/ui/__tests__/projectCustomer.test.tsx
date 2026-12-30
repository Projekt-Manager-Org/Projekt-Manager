/**
 * The customer on the Project Detail Page: fixed (#1577), with the way to the
 * customer's own data (#1510).
 *
 * <App /> with the real stores and API client; only `fetch` is stubbed.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { STRINGS } from '@/config/strings';
import { useProjectStore } from '@/state/projectStore';
import { CUSTOMER, openAs, stubServer } from '@/test/stubbedApp';

const PATH = '/projects/geplant';
const customerCard = () => within(screen.getByTestId('project-detail-customer'));

afterEach(() => {
  useProjectStore.setState({ projects: [] });
  vi.unstubAllGlobals();
});

it('#1577: the customer is plain text to a user who may edit the project', async () => {
  stubServer();
  openAs('office', PATH);

  expect(await screen.findByTestId('project-detail-site-address-edit')).toBeInTheDocument();
  expect(customerCard().getByText(CUSTOMER.name)).toBeInTheDocument();
  expect(customerCard().queryByRole('button')).not.toBeInTheDocument();
});

it.each([
  { who: 'a worker', role: 'worker' as const, path: PATH },
  {
    who: 'the office, on an archived project',
    role: 'office' as const,
    path: '/projects/archiviert',
  },
])('#1510: customer and Baustelle are plain text for $who', async ({ role, path }) => {
  stubServer();
  openAs(role, path);

  expect(await screen.findByText(CUSTOMER.name)).toBeInTheDocument();
  expect(screen.getByTestId('project-detail-site-address')).toHaveTextContent('Hauptstr. 1');
  expect(customerCard().queryByRole('button')).not.toBeInTheDocument();
  expect(
    within(screen.getByTestId('project-detail-site-address')).queryByRole('button'),
  ).not.toBeInTheDocument();
});

describe('`Kundendaten öffnen`', () => {
  const follow = async () => {
    stubServer();
    const router = openAs('bookkeeper', PATH);
    await userEvent.click(await screen.findByRole('link', { name: STRINGS.projects.openCustomer }));
    return router;
  };

  it("#1510: opens the customer's form; closed, it stays closed and Back returns to the project", async () => {
    const router = await follow();
    expect(await screen.findByTestId('customer-name-input')).toHaveValue(CUSTOMER.name);

    await userEvent.keyboard('{Escape}');

    expect(screen.queryByTestId('customer-name-input')).not.toBeInTheDocument();
    expect(router.state.location).toMatchObject({ pathname: '/customers', search: '' });
    await act(async () => void router.navigate(-1));
    expect(await screen.findByTestId('project-detail-customer')).toBeInTheDocument();
  });

  it('is not offered to a worker, who may not open the Kunden view', async () => {
    stubServer();
    openAs('worker', PATH);

    await screen.findByText(CUSTOMER.name);
    expect(
      screen.queryByRole('link', { name: STRINGS.projects.openCustomer }),
    ).not.toBeInTheDocument();
  });

  it('for a customer that no longer exists, the Kunden view shows the message and its list', async () => {
    stubServer({
      answers: {
        '/api/customers/weg': new Response(
          JSON.stringify({ code: 'NOT_FOUND', message: 'Kunde nicht gefunden.' }),
          { status: 404 },
        ),
      },
    });
    openAs('office', '/customers?editCustomer=weg');

    expect(await screen.findByText('Kunde nicht gefunden.')).toBeInTheDocument();
    expect(await screen.findByRole('cell', { name: CUSTOMER.name })).toBeInTheDocument();
    expect(screen.queryByTestId('customer-name-input')).not.toBeInTheDocument();
  });
});
