---
name: store-release
description: Prepare and submit a Flutter app to the App Store and Google Play, with listing assets, privacy forms, and a human approval gate before every submission.
slug: store-release
tags:
  - release
  - publishing
  - fastlane
---

# Store Release

Use this skill to take a finished app through review on both stores.

## Preconditions

- Version and build numbers are bumped and recorded in the task.
- The app passed the flutter-app-scaffold definition of done.
- Store accounts, signing keys, and API keys exist as Paperclip secrets. Never print them.

## Google Play

- New personal accounts cannot publish to production until a closed test runs with at least 12 opted-in testers for 14 continuous days. Plan the closed test as its own task and start it early.
- Complete the Data safety form, content rating questionnaire, and target audience section. Answers must match the app's real behavior.
- Upload the AAB through the Play Developer API (fastlane `supply` or equivalent) to the internal testing track first, then promote.
- Roll out to production gradually with a staged percentage unless the human owner says otherwise.

## App Store

- Build with the current stable iOS SDK and pass a local `flutter build ipa` before upload.
- Complete the privacy nutrition labels and the App Privacy manifest. Declare ATT usage if ads use tracking.
- Submit with localized metadata and screenshots for every supported size class.
- Expect the spam guideline (4.3) to apply to small utility apps. The listing must sell the app's own differentiation, not the category.
- Release manually or with phased release per the human owner's choice.

## Human approval gate

Never call a store submission API without a completed human approval on the task. Post a submission summary first: version, track, listing highlights, privacy declarations, and the store rules that most likely apply. Only submit after the approval is recorded.

## After submission

Track review status on the task. On rejection, record the exact guideline, propose the smallest fix, and route the plan through the Factory Lead. On approval, record the live URL and hand the app to the Growth Analyst.
