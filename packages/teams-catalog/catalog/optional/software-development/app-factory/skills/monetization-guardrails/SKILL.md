---
name: monetization-guardrails
description: Store policy rules for subscription and ad monetization that every app must pass before release.
slug: monetization-guardrails
tags:
  - policy
  - monetization
  - compliance
---

# Monetization Guardrails

Use this skill when building, reviewing, or releasing any factory app. These rules exist to keep accounts alive.

## Subscriptions

- Apple requires its own in-app purchase for digital goods and features (guideline 3.1.1). Never link out to an external payment for them.
- Auto-renewable subscriptions need clear price and period disclosure, easy cancellation, restore purchases, and working terms and privacy links.
- Do not gate basic app identity behind the paywall. The free tier must show the app's real function.
- The Apple Small Business Program applies below the first million dollars of annual proceeds; plan commission at 15 percent, not 30, for forecasting.

## Ads

- An app must do something real beyond showing ads. Apps whose main value is ads get rejected under Apple 4.3 and removed under Play's minimum function policy.
- Interstitials must not appear on launch, on every tap, or between rapid actions. Rewarded ads must always be user-initiated.
- Misplaced or accidental clicks are a policy violation risk. Leave spacing around ad units and never place ads near buttons.
- Use the UMP consent flow for EEA users and the ATT prompt on iOS before any personalized ads.
- Publish app-ads.txt at the app's developer site root and keep ad unit IDs in configuration, not hardcoded in screens.

## Account health

- Ship apps that differ in function, design, and listing copy. Store systems flag networks of similar apps, and one termination can take the whole portfolio down.
- One developer account is a single point of failure. Keep the publication cadence conservative until the account has history, and record the store policy events of every submission.
- Keep a written, testable privacy policy for every app and keep its URL live.
