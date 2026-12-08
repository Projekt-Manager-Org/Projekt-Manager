/**
 * AC-757: the site address dialog is locked while its save is in flight.
 * A stored address keeps the identical-address toggle off, so the address
 * inputs are enabled until the save starts.
 * The API client is stubbed at the module boundary; real stores run.
 */

import { describe, it, expect, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { deferred, expectDialogLocked } from '@/test/dialogInFlight';

const projectUpdateMock = vi.fn();

vi.mock('@/api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/api/client')>()),
  projectApi: {
    update: (...args: unknown[]) => projectUpdateMock(...args),
    list: vi.fn().mockResolvedValue({ ok: true, data: { data: [], total: 0 } }),
  },
}));

const { SiteAddressEditModal } = await import('@/ui/detail/SiteAddressEditModal');

describe('SiteAddressEditModal', () => {
  it('AC-757: locks the dialog while the save is in flight', async () => {
    const update = deferred<unknown>();
    projectUpdateMock.mockReturnValue(update.promise);
    const onClose = vi.fn();
    const user = userEvent.setup();
    render(
      <SiteAddressEditModal
        projectId="p-1"
        initial={{ street: 'Hauptstr. 1', zip: '12345', city: 'Berlin' }}
        customerAddress={null}
        onClose={onClose}
      />,
    );

    await user.click(screen.getByTestId('project-site-save'));
    await waitFor(() => expect(projectUpdateMock).toHaveBeenCalledTimes(1));

    await expectDialogLocked(screen.getByTestId('site-address-modal'), onClose);

    await act(async () => update.resolve({ ok: true, data: { id: 'p-1' } }));
  });
});
