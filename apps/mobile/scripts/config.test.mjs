import { describe, expect, it } from 'vitest';
import { brand } from '@project/domain';
import { apiOrigin, capacitorConfig, syncNative } from './config.mjs';

describe('phone app config', () => {
  it('takes the name and ID from brand.ts and loads the built files', () => {
    const c = capacitorConfig();
    expect(c).toMatchObject({ appId: brand.appId, appName: brand.name, webDir: 'www', android: { useLegacyBridge: true, allowMixedContent: false } });
    expect(c.server).toBeUndefined();
  });

  it('loads a dev server only on the local network', () => {
    expect(capacitorConfig({ live: 'http://192.168.1.20:5173/app/' }).server).toEqual({ url: 'http://192.168.1.20:5173/app/', cleartext: true });
    expect(() => capacitorConfig({ live: 'http://evil.example:5173/app/' })).toThrow(/--live/);
    expect(() => capacitorConfig({ live: 'https://app.example.ng/app/' })).toThrow(/--live/);
  });

  it('builds in an HTTPS API address with no path', () => {
    expect(apiOrigin('https://app.example.ng')).toBe('https://app.example.ng');
    expect(apiOrigin('https://app.example.ng/')).toBe('https://app.example.ng');
    expect(() => apiOrigin(undefined)).toThrow(/MOBILE_API_ORIGIN/);
    expect(() => apiOrigin('http://app.example.ng')).toThrow(/https/);
    expect(() => apiOrigin('https://app.example.ng/v1')).toThrow(/no path/);
  });

  it('keeps native display names from brand.ts and stops on an app ID that drifted', () => {
    const files = { androidStrings: 's', androidGradle: 'g', iosPlist: 'p', iosProject: 'x' };
    const fs = {
      s: '<string name="app_name">Old</string><string name="title_activity_main">Old</string>',
      g: `applicationId "${brand.appId}"`,
      p: '<key>CFBundleDisplayName</key>\n        <string>Old</string>',
      x: `PRODUCT_BUNDLE_IDENTIFIER = ${brand.appId};\nPRODUCT_BUNDLE_IDENTIFIER = ${brand.appId};`,
    };
    const out = {};
    expect(syncNative(files, (f) => fs[f], (f, v) => (out[f] = v))).toEqual([]);
    expect(out.s).toBe(`<string name="app_name">${brand.name}</string><string name="title_activity_main">${brand.name}</string>`);
    expect(out.p).toContain(`<string>${brand.name}</string>`);
    fs.x = 'PRODUCT_BUNDLE_IDENTIFIER = com.other.app;';
    fs.g = 'applicationId "com.other.app"';
    expect(syncNative(files, (f) => fs[f], () => undefined)).toHaveLength(2);
  });
});
