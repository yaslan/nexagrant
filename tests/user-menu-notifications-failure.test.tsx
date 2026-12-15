// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, act } from '@testing-library/react';

/**
 * NG-490 — the bell's list read may reject (500, or a non-RSC answer during a client
 * navigation). Before the fix `refreshNotifications` had no `.catch`, so the rejection
 * was unhandled. Now a failure is logged with `console.warn` while the menu is still
 * mounted, and ignored once it has gone; no state is set after unmount.
 */

const h = vi.hoisted(() => ({
  listNotifications: vi.fn(),
  markNotificationsRead: vi.fn(),
}));

vi.mock('@/actions/user/notifications', () => ({
  listNotifications: h.listNotifications,
  markNotificationsRead: h.markNotificationsRead,
}));
vi.mock('next/navigation', () => ({
  usePathname: () => '/tr/demo-sme/pipeline',
  useRouter: () => ({ push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('next/link', () => ({
  default: ({ children, ...rest }: { children: unknown } & Record<string, unknown>) => ({ type: 'a', props: rest, children }),
}));
vi.mock('next/image', () => ({ default: () => null }));
vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key }));
vi.mock('next-auth/react', () => ({ signOut: vi.fn() }));
vi.mock('@/lib/actions/auth', () => ({ logoutAction: vi.fn() }));
vi.mock('@/lib/hooks/use-optional-session', () => ({ useOptionalSession: () => null }));
vi.mock('@/components/ThemeProvider', () => ({
  useTheme: () => ({ theme: 'system', setTheme: vi.fn() }),
}));

import UserMenu from '@/components/UserMenu';

const PROPS = { locale: 'tr', userEmail: 'ayse@example.test', userName: 'Ayşe' };
const LEAVE_GRACE_MS = 1500;

describe('UserMenu bell: failed notification load (NG-490)', () => {
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.useFakeTimers();
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    h.markNotificationsRead.mockResolvedValue({ ok: true, updated: 0 });
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
    h.listNotifications.mockReset();
  });

  it('logs a warning when the load rejects while the menu is still mounted', async () => {
    h.listNotifications.mockRejectedValue(new Error('An unexpected response was received from the server.'));
    render(<UserMenu {...PROPS} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(LEAVE_GRACE_MS + 100);
    });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain('[user menu] notifications failed to load');
    expect(String(warn.mock.calls[0]?.[0])).toContain('An unexpected response was received from the server.');
  });

  it('stays silent when the menu unmounts before the rejection', async () => {
    let reject!: (e: unknown) => void;
    h.listNotifications.mockReturnValue(new Promise((_, rej) => (reject = rej)));
    const view = render(<UserMenu {...PROPS} />);
    view.unmount();
    await act(async () => {
      reject(new Error('late failure'));
      await vi.advanceTimersByTimeAsync(LEAVE_GRACE_MS + 100);
    });
    expect(warn).not.toHaveBeenCalled();
  });

  it('stays silent when the menu unmounts within the grace period after the rejection', async () => {
    h.listNotifications.mockRejectedValue(new Error('boom'));
    const view = render(<UserMenu {...PROPS} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    view.unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(LEAVE_GRACE_MS + 100);
    });
    expect(warn).not.toHaveBeenCalled();
  });

  it('does not warn when the load succeeds', async () => {
    h.listNotifications.mockResolvedValue({ ok: true, notifications: [], unreadCount: 0 });
    render(<UserMenu {...PROPS} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(LEAVE_GRACE_MS + 100);
    });
    expect(warn).not.toHaveBeenCalled();
  });
});
