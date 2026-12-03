---
name: flutter-app-scaffold
description: Generate a small Flutter app from a build brief with RevenueCat subscriptions and AdMob, using one consistent project layout.
slug: flutter-app-scaffold
tags:
  - flutter
  - mobile
  - scaffolding
---

# Flutter App Scaffold

Use this skill to implement one app per task from its build brief.

## Project layout

Create one repository per app with a `app.yaml` manifest at the root that records the brief parameters: app name, working title, bundle identifiers, theme colors, screen list, subscription products, and ad unit plan. If the app owner has supplied a factory base template, generate the app from it. If no template exists yet, create the initial scaffold yourself with the layout below, so every app shares the same structure:

- `lib/core/` for theme, routing, and configuration loaded from the manifest.
- `lib/features/<screen>/` for each screen in the brief.
- `lib/paywall/` for the paywall screen and entitlement checks.
- `lib/ads/` for the ad service wrapper.

## Subscriptions

Use RevenueCat for both stores. Configure the entitlements and offerings in the RevenueCat dashboard before wiring the code. The code must:

- Gate paid features behind one entitlement, checked at app start.
- Show a paywall with price, period, trial terms, and restore purchases.
- Link to terms of use and privacy policy from the paywall. Apple requires both for auto-renewable subscriptions.
- Handle the `purchaseCompleted`, `restoreCompleted`, and error states without dead ends.

## Ads

Use the `google_mobile_ads` package. The code must:

- Load ads through one wrapper service, never inline in screens.
- Show rewarded ads as the free path to a paid feature, and interstitials only at natural breaks.
- Show the App Tracking Transparency prompt on iOS before personalized ads, and a consent flow (UMP) for EEA users.
- Keep the app usable when ads fail to load.

## Differentiation checklist

Before you finish, verify against the brief:

- The differentiation angle from the brief exists in the running app.
- Naming, icon, color scheme, and copy differ from the category leaders named in the brief.
- The app has real standalone function; it is not a shell for ads or a paywall.

## Definition of done

Run `flutter analyze`, `flutter test`, and a debug build for Android and iOS, or state exactly which step cannot run in this environment and why. Attach the results to the task before handover.
