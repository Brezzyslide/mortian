# ADR 0002: Phone apps wrap the customer app (Capacitor)

**Status:** accepted · 2026-12-03 · replaces the Expo rider app planned in the original layout

## Decision

- The Android and iOS apps are the customer/rider app (`apps/web`) inside a Capacitor shell (`apps/mobile`). Customers and riders use one app, as they already do on the web.
- The pages ship inside the app; the API is called cross-origin with bearer tokens.
- Native code is used only where the web cannot do the job: rider location with the screen locked. Push to the apps (FCM/APNs) is the next native piece.

## Why

- One developer, one UI: every screen, rule and test already exists in `apps/web`. A React Native app would duplicate all of it.
- Low-cost Android phones get the same small bundle; the native layer adds about 10 KB, loaded only inside the app.

## Consequences

- Store review sees a real app (background location, notifications), not a website link. Pricing must still meet Apple's lending rules (APR at most 36%, no repayment due in 60 days or less) before the iOS app is submitted.
- Anything that must run with the app closed needs a native plugin, not page code.
