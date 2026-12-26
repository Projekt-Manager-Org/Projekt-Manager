/** The push side of a browser, which jsdom lacks, for the component tests. */

import { vi } from 'vitest';

export const THIS_DEVICE = 'https://push.test.example/this-device';

/**
 * Installs a browser that has not asked for permission yet and, when asked,
 * gives the user's `answer`. `vi.unstubAllGlobals()` removes it.
 */
export function stubPushBrowser({
  permission = 'default',
  answer = 'granted',
  subscribed = false,
}: {
  permission?: NotificationPermission;
  answer?: NotificationPermission;
  subscribed?: boolean;
} = {}) {
  let current: PushSubscription | null = null;
  const device = {
    endpoint: THIS_DEVICE,
    // 0xfb 0xff is `-_8` in base64url, `+/8=` in base64.
    getKey: (name: string) => new Uint8Array(name === 'p256dh' ? [0xfb, 0xff] : [1]).buffer,
    unsubscribe: async () => {
      current = null;
      return true;
    },
  } as unknown as PushSubscription;
  if (subscribed) current = device;

  const subscribe = vi.fn(
    async (_options: PushSubscriptionOptionsInit): Promise<PushSubscription | null> =>
      (current = device),
  );
  const notification = {
    permission,
    requestPermission: vi.fn(async () => (notification.permission = answer)),
  };
  const register = vi.fn(async (_url: string) => registration);
  const registration = { pushManager: { subscribe, getSubscription: async () => current } };
  vi.stubGlobal('Notification', notification);
  vi.stubGlobal('PushManager', class {});
  // jsdom reads the rest of `navigator` off its own object.
  vi.stubGlobal(
    'navigator',
    new Proxy(navigator, {
      has: (target, key) => key === 'serviceWorker' || key in target,
      get: (target, key) => {
        if (key !== 'serviceWorker') return Reflect.get(target, key, target);
        return {
          register,
          ready: Promise.resolve(registration),
          getRegistration: async () => registration,
          addEventListener: () => {},
          removeEventListener: () => {},
        };
      },
    }),
  );
  return {
    register,
    requestPermission: notification.requestPermission,
    subscribe,
    isSubscribed: () => current !== null,
  };
}
