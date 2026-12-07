import { brand } from '@project/domain';

/**
 * The Capacitor config, built from brand.ts so the app's name and ID live in one place.
 * `live` (development only) loads the app from a running dev server instead of the built files.
 */
export function capacitorConfig({ live } = {}) {
  const config = {
    appId: brand.appId,
    appName: brand.name,
    webDir: 'www',
    android: {
      // The background-location plugin needs this, or updates stop after 5 minutes in the background.
      useLegacyBridge: true,
      allowMixedContent: false,
    },
    ios: { contentInset: 'never' },
    plugins: {},
  };
  if (live) {
    if (!/^http:\/\/(10\.0\.2\.2|localhost|127\.0\.0\.1|192\.168\.\d+\.\d+|10\.\d+\.\d+\.\d+):\d+\/app\/$/.test(live)) {
      throw new Error('--live must be a dev server on this network, e.g. http://192.168.1.20:5173/app/');
    }
    config.server = { url: live, cleartext: true };
  }
  return config;
}

/** The API address built into the app. Must be HTTPS: the phone talks to it over the internet. */
export function apiOrigin(value) {
  if (!value) throw new Error('Set MOBILE_API_ORIGIN to the API address, e.g. https://app.example.ng');
  let u;
  try {
    u = new URL(value);
  } catch {
    throw new Error(`MOBILE_API_ORIGIN is not a URL: ${value}`);
  }
  if (u.protocol !== 'https:' || u.pathname !== '/' || u.search || u.hash || u.username) {
    throw new Error('MOBILE_API_ORIGIN must be https://host with no path, e.g. https://app.example.ng');
  }
  return u.origin;
}

/**
 * Keeps the native projects' display names in step with brand.ts, and refuses to build if their
 * app ID has drifted from it (an ID cannot be renamed by search-and-replace once published).
 */
export function syncNative(files, read, write) {
  const problems = [];
  const strings = read(files.androidStrings);
  write(
    files.androidStrings,
    strings
      .replace(/(<string name="app_name">)[^<]*(<\/string>)/, `$1${xml(brand.name)}$2`)
      .replace(/(<string name="title_activity_main">)[^<]*(<\/string>)/, `$1${xml(brand.name)}$2`),
  );
  const plist = read(files.iosPlist);
  write(files.iosPlist, plist.replace(/(<key>CFBundleDisplayName<\/key>\s*<string>)[^<]*(<\/string>)/, `$1${xml(brand.name)}$2`));
  if (!read(files.androidGradle).includes(`applicationId "${brand.appId}"`)) problems.push(`android/app/build.gradle applicationId is not ${brand.appId}`);
  const ids = [...read(files.iosProject).matchAll(/PRODUCT_BUNDLE_IDENTIFIER = ([^;]+);/g)].map((m) => m[1]);
  if (ids.length === 0 || ids.some((id) => id !== brand.appId)) problems.push(`iOS bundle ID is not ${brand.appId}`);
  return problems;
}

const xml = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/'/g, "\\'");
