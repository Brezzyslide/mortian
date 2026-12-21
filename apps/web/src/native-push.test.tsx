import { beforeEach, describe, expect, it, vi } from 'vitest';

const plugin = vi.hoisted(() => {
  const listeners: Record<string, (x: unknown) => void> = {};
  return {
    listeners,
    perm: 'prompt' as string,
    addListener: vi.fn(async (ev: string, fn: (x: unknown) => void) => ((listeners[ev] = fn), { remove: async () => undefined })),
    checkPermissions: vi.fn(async () => ({ receive: plugin.perm })),
    requestPermissions: vi.fn(async () => ({ receive: plugin.perm === 'prompt' ? 'granted' : plugin.perm })),
    register: vi.fn(async () => undefined),
    unregister: vi.fn(async () => undefined),
  };
});
vi.mock('@capacitor/push-notifications', () => ({ PushNotifications: plugin }));
const api = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock('./api', () => ({ api }));

describe('push in the phone apps', () => {
  beforeEach(() => {
    vi.resetModules();
    api.mockClear();
    plugin.register.mockClear();
    (globalThis as { Capacitor?: unknown }).Capacitor = { getPlatform: () => 'android' };
  });

  it('asks once, registers, and sends the device token for the signed-in person', async () => {
    plugin.perm = 'prompt';
    const { startPush } = await import('./native-push');
    await startPush(() => undefined);
    expect(plugin.requestPermissions).toHaveBeenCalled();
    expect(plugin.register).toHaveBeenCalled();
    plugin.listeners['registration']!({ value: 'fcm-token-xyz-0123456789' });
    expect(api).toHaveBeenCalledWith('/me/push/devices', { body: { platform: 'android', token: 'fcm-token-xyz-0123456789' } });
  });

  it('refused permission: nothing is registered (the inbox still has every message)', async () => {
    plugin.perm = 'denied';
    const { startPush } = await import('./native-push');
    await startPush(() => undefined);
    expect(plugin.register).not.toHaveBeenCalled();
  });

  it('a tapped notification opens its page inside the app, and nothing else', async () => {
    plugin.perm = 'granted';
    const go = vi.fn();
    const { startPush } = await import('./native-push');
    await startPush(go);
    const tap = (url: unknown) => plugin.listeners['pushNotificationActionPerformed']!({ actionId: 'tap', notification: { data: { url } } });
    tap('/app/deliveries/DJ-000012');
    tap('https://evil.example/');
    tap('javascript:alert(1)');
    tap(42);
    expect(go.mock.calls).toEqual([['/app/deliveries/DJ-000012']]);
  });

  it('not on iPhone yet: no permission prompt, nothing registered', async () => {
    (globalThis as { Capacitor?: unknown }).Capacitor = { getPlatform: () => 'ios' };
    plugin.perm = 'prompt';
    plugin.requestPermissions.mockClear();
    const { startPush } = await import('./native-push');
    await startPush(() => undefined);
    expect(plugin.requestPermissions).not.toHaveBeenCalled();
    expect(plugin.register).not.toHaveBeenCalled();
  });

  it('signing out removes this device', async () => {
    plugin.perm = 'granted';
    const { startPush, stopPush } = await import('./native-push');
    await startPush(() => undefined);
    plugin.listeners['registration']!({ value: 'fcm-token-xyz-0123456789' });
    await stopPush();
    expect(api).toHaveBeenLastCalledWith('/me/push/devices', { method: 'DELETE', body: { token: 'fcm-token-xyz-0123456789' } });
    expect(plugin.unregister).toHaveBeenCalled();
  });
});
