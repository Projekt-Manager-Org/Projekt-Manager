/**
 * Going from one project's page straight to another's: a form open on the first
 * must not stay, or it would save its input to the second.
 *
 * <App /> with the real stores and API client; only `fetch` is stubbed.
 */

import { it, expect, vi, afterEach } from 'vitest';
import { act, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { STRINGS } from '@/config/strings';
import { useProjectStore } from '@/state/projectStore';
import { ADDRESS, openAs, PROJECTS, stubServer } from '@/test/stubbedApp';

const CUSTOMER_FORM = { card: 'project-detail-customer', input: 'customer-name-input' };
const SITE_FORM = {
  card: 'project-detail-site-address-edit',
  input: 'project-site-street-input',
};

/** Opens the form on the second of two projects; Back leads to the first. */
async function openForm({ card, input }: typeof SITE_FORM) {
  const [first, second] = PROJECTS;
  const withAddress = { ...second!, siteAddress: ADDRESS };
  stubServer({
    answers: {
      '/api/projects': { data: [first, withAddress], total: 2 },
      '/api/projects/faellig': withAddress,
    },
  });
  const router = openAs('office', '/projects/geplant');
  await screen.findByText('P-geplant');
  await act(async () => void router.navigate('/projects/faellig'));
  await screen.findByText('P-faellig');
  await userEvent.click(screen.getByTestId(card));
  const field = await screen.findByTestId(input);
  return { field, goBack: () => act(async () => void router.navigate(-1)) };
}

afterEach(() => {
  useProjectStore.setState({ projects: [] });
  vi.unstubAllGlobals();
});

it.each([
  { form: 'customer', ...CUSTOMER_FORM },
  { form: 'site address', ...SITE_FORM },
])('AC-877: a discarded $form form closes', async (row) => {
  const { field, goBack } = await openForm(row);
  await userEvent.type(field, ' neu');

  await goBack();
  await screen.findByText(STRINGS.ui.discardInputConfirm);
  await userEvent.click(screen.getByTestId('confirm-ok'));

  await screen.findByText('P-geplant');
  expect(screen.queryByTestId(row.input)).not.toBeInTheDocument();
});

it('#1508: an unchanged site address form closes', async () => {
  const { goBack } = await openForm(SITE_FORM);

  await goBack();

  await screen.findByText('P-geplant');
  expect(screen.queryByTestId(SITE_FORM.input)).not.toBeInTheDocument();
});
