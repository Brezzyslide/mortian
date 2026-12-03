/**
 * Builds the customer/rider web app for the phone apps and writes capacitor.config.json.
 *
 *   MOBILE_API_ORIGIN=https://app.example.ng node scripts/prepare.mjs
 *   node scripts/prepare.mjs --live http://192.168.1.20:5173/app/     (development: load from `pnpm dev`)
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { apiOrigin, capacitorConfig, syncNative } from './config.mjs';

const here = dirname(dirname(fileURLToPath(import.meta.url)));
const liveAt = process.argv.indexOf('--live');
const live = liveAt > 0 ? process.argv[liveAt + 1] : undefined;

const problems = syncNative(
  {
    androidStrings: join(here, 'android/app/src/main/res/values/strings.xml'),
    androidGradle: join(here, 'android/app/build.gradle'),
    iosPlist: join(here, 'ios/App/App/Info.plist'),
    iosProject: join(here, 'ios/App/App.xcodeproj/project.pbxproj'),
  },
  (f) => readFileSync(f, 'utf8'),
  (f, s) => writeFileSync(f, s),
);
if (problems.length) {
  console.error(`The app ID in brand.ts and the native projects differ:\n- ${problems.join('\n- ')}\nSee docs/mobile.md before changing it.`);
  process.exit(1);
}

writeFileSync(join(here, 'capacitor.config.json'), JSON.stringify(capacitorConfig({ live }), null, 2) + '\n');

const www = join(here, 'www');
rmSync(www, { recursive: true, force: true });
mkdirSync(www, { recursive: true });
if (live) {
  // Capacitor still needs a web folder; the app loads from the dev server instead.
  writeFileSync(join(www, 'index.html'), '<!doctype html><title>dev</title>\n');
  console.log(`Development build: the app loads ${live}. Never upload this build.`);
} else {
  const origin = apiOrigin(process.env.MOBILE_API_ORIGIN);
  // Served from the root inside the app; the app's own routes (/app/…) are client-side.
  execFileSync('pnpm', ['--filter', '@project/web', 'exec', 'vite', 'build', '--base', '/', '--outDir', www, '--emptyOutDir'], {
    stdio: 'inherit',
    env: { ...process.env, VITE_API_ORIGIN: origin },
  });
  // Source maps stay out of the app package.
  for (const f of readdirSync(join(www, 'assets'))) if (f.endsWith('.map')) rmSync(join(www, 'assets', f));
  console.log(`Built for ${origin}`);
}
