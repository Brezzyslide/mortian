# Phone apps (Android and iOS)

`apps/mobile` wraps the customer/rider app (`apps/web`) in a [Capacitor](https://capacitorjs.com) 8 shell. See [ADR 0002](adr/0002-phone-apps-capacitor.md).

## What is native

| Piece | How |
| --- | --- |
| Pages | The web app, built into the app (`www/`), served from `https://localhost` (Android) or `capacitor://localhost` (iOS). Same screens as the browser. |
| API | Called at `MOBILE_API_ORIGIN` (built in). The API allows those two origins (`NATIVE_APP_ORIGINS`), no cookies or credentials. |
| Rider location | `@capacitor-community/background-geolocation`. While the rider is **online** it reports every 20 s at most (and only after 30 m of movement), with the screen locked, through native HTTP. Android shows a notification the whole time ("you are online"); iOS shows the blue location indicator. Going offline or signing out stops it. In the browser the page still reports every 30 s while open. |
| Camera | The web page's camera step (`<input type="file" capture>`) for ID, bike and parcel photos. iOS needs `NSCameraUsageDescription` (and `NSPhotoLibraryUsageDescription` for document uploads) in `Info.plist`, or the app crashes on "Take Photo". Android opens the camera through Capacitor's file chooser without declaring the camera permission. **The pages are built into the app**, so any change to these screens reaches phones only in a new app build. |
| Notifications permission | `@capacitor/local-notifications`, only to ask for Android 13+'s notification permission so the "you are online" notification is visible. |
| Backups | Off on Android (`allowBackup="false"`, no cloud backup or device transfer), so the sign-in token never moves to another phone. |

Not native yet: **push notifications**. Web push does not work inside the app's web view. App push needs a Firebase project (Android) and an APNs key (iOS); it will be a `Push` port in `packages/adapters` with a sandbox first, per `docs/integrations.md`.

Safeguards hold in the app: no contacts permission, no device admin or locking, location only while the rider chooses to be online.

## Building

Needs the Android SDK (Android Studio) for Android, and a Mac with Xcode for iOS.

**Debug APK without a local SDK:** GitHub → Actions → *Android debug build* → Run workflow (API address defaults to staging). The APK is attached to the run for 14 days. iOS still needs a Mac.

```bash
pnpm install && pnpm build
cd apps/mobile
MOBILE_API_ORIGIN=https://<staging address> pnpm android        # builds the web app, syncs, opens Android Studio
MOBILE_API_ORIGIN=https://<staging address> pnpm android:debug  # or a debug APK: android/app/build/outputs/apk/debug/
MOBILE_API_ORIGIN=https://<staging address> pnpm ios            # on a Mac: opens Xcode
```

`scripts/prepare.mjs` builds the web app for the phone (root path, no source maps), writes `capacitor.config.json` from `brand.ts`, and sets the apps' display names from `brand.ts`.

**Against your Mac while developing:** run `pnpm local`, then `pnpm dev` in `apps/web` with `--host`, and

```bash
node scripts/prepare.mjs --live http://<your Mac's LAN IP>:5173/app/ && npx cap sync android && npx cap run android
```

The app then loads the dev server (same origin, so no API address is needed). Never upload a `--live` build.

## Push notifications

**Android: Firebase Cloud Messaging.** The app asks for permission once the person is signed in, registers the device (`POST /v1/me/push/devices`) and opens the message's page when a notification is tapped (pages inside the app only). Signing out removes the device. Every message is also in the in-app inbox, so a refused permission only loses the lock-screen alert.

Setup (once, per Firebase project `Ownam`, owned by `admin@mortian.com.ng`):
1. **The app's Firebase config:** `google-services.json` for Android app `com.mortian.ownam`. It is kept out of the repo (`.gitignore`): put its contents in the GitHub secret **`GOOGLE_SERVICES_JSON`**. The Android build writes it into `android/app/`, checks it is for `com.mortian.ownam`, and builds without push (with a warning) if the secret is missing.
2. **The server's key:** the service-account JSON (Project settings → Service accounts → Generate new private key) goes in the Secrets Manager secret described "Firebase service-account key…" (af-south-1). Then set `fcmPush: true` for the stage in `infra/lib/stage.ts` and deploy. Not before: the API refuses to start with anything but a real service-account key in it.

**iPhone: not yet.** On iOS the push plugin returns an APNs device token, which Firebase's send API cannot use, so the iPhone app does not register. iPhone push needs the Apple developer account and a choice between sending through APNs directly (the `.p8` key, Key ID, Team ID) or adding Firebase's iOS SDK.

## App ID

`brand.appId` (`com.mortian.ownam` for now) is the Android application ID and iOS bundle ID. **It can never change once the app is in a store.** Confirm it before the first upload. Changing it before then means editing `brand.ts`, `android/app/build.gradle` (`namespace`, `applicationId`), moving `android/app/src/main/java/...`, and the iOS bundle ID in Xcode; `prepare.mjs` refuses to build while they differ.

## Before store submission

- **Google Maps key:** add `https://localhost/*` (Android) and `capacitor://localhost/*` (iOS) to the browser key's website restrictions, or the map will not load in the app.
- **Icons and splash:** still Capacitor's defaults. Generate from final artwork with `npx @capacitor/assets generate`.
- **Signing:** Play upload key and Apple distribution certificate, kept outside the repo.
- **Google Play:** declare the location foreground service (rider jobs), fill the data-safety form (location while online; phone number; ID documents), and the loan-app requirements (FCCPC approval letter for Nigeria).
- **App Store:** explain background location in review notes (riders online for jobs). Lending apps: APR at most 36% including fees and no full repayment due in 60 days or less (guideline 3.2.2). The current placeholder tiers do not meet this.
