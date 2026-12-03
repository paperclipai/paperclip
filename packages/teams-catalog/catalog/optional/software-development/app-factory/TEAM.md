---
name: App Factory
description: Optional mobile app factory team that scouts growing app categories, builds Flutter apps with subscriptions and ads, and publishes them to the App Store and Google Play through a daily pipeline.
schema: agentcompanies/v1
slug: app-factory
category: software-development
key: paperclipai/optional/software-development/app-factory
manager: agents/factory-lead/AGENTS.md
includes:
  - skills/trend-scouting/SKILL.md
  - skills/flutter-app-scaffold/SKILL.md
  - skills/store-release/SKILL.md
  - skills/monetization-guardrails/SKILL.md
  - projects/app-pipeline/PROJECT.md
defaultInstall: false
recommendedForCompanyTypes:
  - startup
  - software
  - agency
tags:
  - mobile
  - flutter
  - publishing
  - monetization
  - routines
---

# App Factory

This optional team runs a repeatable pipeline for small utility mobile apps. It researches growing app categories, builds one Flutter codebase per app, and ships it to both stores with subscription and ad monetization.

## Contents

- `FactoryLead` — pipeline lead who turns a build brief into a scoped app task and guards release quality.
- `TrendScout` — daily research routine for growing categories and build briefs.
- `FlutterBuilder` — implements the app from the build brief with RevenueCat subscriptions and AdMob.
- `StorePublisher` — prepares listings, submits builds, and tracks review status on both stores.
- `GrowthAnalyst` — weekly portfolio review of retention, revenue, and ad performance.
- `app-pipeline` project — rolling backlog from build brief to published app.
- `daily-trend-scout` routine — recurring trend research.
- `weekly-portfolio-review` routine — recurring portfolio performance review.

## Operating notes

- Publication pace is bounded by store policy, not by the pipeline. New Google Play personal accounts need a closed test with 12 testers for 14 continuous days before production access. Apple reviews each submission and applies its spam guideline to duplicate apps. The pipeline prepares apps daily, but the human owner approves each store submission.
- Every submission requires human approval in Paperclip before the publisher agent calls a store API.
