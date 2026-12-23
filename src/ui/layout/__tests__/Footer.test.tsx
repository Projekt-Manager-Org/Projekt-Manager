/** The footer's version chip (ui/index.md §8.1.2). */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { useAuthStore } from '@/state/authStore';
import { Footer } from '@/ui/layout/Footer';

beforeEach(() => {
  useAuthStore.setState({ authUser: null, authError: null, sessionChecked: true });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Footer version chip — build-time git SHA', () => {
  it('renders the chip with `v` prefix + 7-char SHA when __APP_GIT_SHA__ is set', () => {
    vi.stubGlobal('__APP_GIT_SHA__', 'abc1234');

    render(<Footer />);

    const chip = screen.getByTestId('footer-app-version');
    expect(chip).toBeInTheDocument();
    expect(chip.textContent).toBe('vabc1234');
  });

  it('truncates a full 40-char SHA to 7 chars for display', () => {
    // Belt-and-braces against a future bake-in that ships a full SHA
    // (vite truncates today, but the Footer should not depend on that
    // upstream invariant for the displayed form).
    vi.stubGlobal('__APP_GIT_SHA__', 'd468579abcdef0123456789abcdef0123456789a');

    render(<Footer />);

    expect(screen.getByTestId('footer-app-version').textContent).toBe('vd468579');
  });

  it('renders no chip when __APP_GIT_SHA__ is empty (dev / non-git build)', () => {
    vi.stubGlobal('__APP_GIT_SHA__', '');

    render(<Footer />);

    expect(screen.queryByTestId('footer-app-version')).not.toBeInTheDocument();
  });
});
