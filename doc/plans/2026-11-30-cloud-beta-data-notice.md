# Cloud beta: tell users what session replay shows

Status: plan, 2026-11-30. Two drafts are open. Nothing is merged or switched
on.
Target: the content switch is turned on for production on Friday, December 4,
2026.
Owner: Michael (GTM). Engineering decisions: Dotta and Devin.
This plan is not legal advice. The policy changes are not sent to a legal
advisor for review. The team decides the wording.

## Goal

During the Paperclip Cloud beta, session replays will show work content for
eligible companies. In
[#22820](https://github.com/paperclipai/paperclip/pull/22820), work content is
the task description, document bodies, attachment and artifact previews, and
the file viewer. Comments, chat messages and run output stay masked. The switch
is off by default.

Before the switch is turned on, every hosted user must be told, in the product
and in the policies, what is collected, who can view it, how long it is kept
and what they can do about it. Self-hosted users must be told that none of it
applies to them.

This plan lists the code changes, puts them in priority order, and names the
work that needs no code.

## Decisions this plan builds on

Made by Michael on 2026-11-30.

1. Beta users are opted in to product analytics, including session replay
   with work content. Authorized Paperclip employees and contractors, and the
   tools they use, may view replays.
2. New and existing users are told plainly.
3. Self-hosted telemetry is not tied to a name or email address and holds no
   content.
4. This applies to the beta only. The beta ends at general availability, with
   at least 14 days' notice. On that day the content switch is unset.
5. What is collected during the beta is never sold and never used to train AI
   models, also after the beta ends.
6. Replays are kept for 30 days. Clips saved from a replay follow the same 30
   days. Usage events are kept for 7 years, and the policy says so.
7. Content stays hidden for a company with a Google or Slack connection (the
   check in #22820). For the beta, the policy's rule that no person reads
   connected-account data covers Google and Slack data only.
8. A user can ask for deletion: a member for their own data, an owner for the
   whole organization. A user who was in the beta before the switch and
   objects gets session replay turned off for their organization.
9. Wording: "product analytics, including session replay", not "we record".
10. The notice in the product is the announcement card (see below).
11. The target for the switch in production is Friday, December 4, 2026.
12. Existing users get two days' notice before the switch. The group of active
    beta accounts is small.
13. The notices say replays show tasks, documents and artifacts. They do not
    say chats: #22820 keeps chat messages, comments and run output masked,
    and that code is not changed for this plan.

Answered by Devin on 2026-11-30: "detailed telemetry", which the Terms and the
Privacy Policy describe, is not built yet. When it ships it is opt-in for
self-hosted users. "AI feedback sharing" in instance settings is a separate
opt-in that exists today. The draft Terms name both as the ways that content
from a self-hosted installation can reach Paperclip. The draft Privacy Policy
says only "a feature that shares it with us".

## What users are told, and where

| Surface | Who sees it | Repository | Change |
| --- | --- | --- | --- |
| Sign-up screen | New users | `paperclip-cloud` | Beta sentences under the sign-in buttons |
| Teammate invite email | Invited users | `paperclip-cloud` | One paragraph |
| Notice in the product | Hosted users | None (announcement feed) | One announcement card |
| Email | Existing users | None (email tool) | One email, sent before the switch |
| Privacy Policy and Terms | Everyone | `paperclip-website` | Beta section and related edits |
| README, Telemetry section | Self-hosted users | `paperclip` | One paragraph |

## The notice in the product

Decided on 2026-11-30: Option A, the announcement card. Option B is kept here
for the record.

**Option A: the announcement card (chosen).** The board already shows a
dismissible card from the announcement feed
([doc/ANNOUNCEMENTS.md](../ANNOUNCEMENTS.md)). It has an eyebrow, a title, a
description of up to 400 characters, one or two actions and a dismissal that
is stored for each user. It does not block the page.

- A deployment can point its instances at its own feed with
  `PAPERCLIP_ANNOUNCEMENTS_FEED_URL`. Cloud sets that variable for hosted
  stacks, so self-hosted instances never see the notice.
- No board code change is needed. The work is one published manifest and one
  fleet setting.
- Limits: the feed holds one announcement at a time, so the notice replaces
  the current card on hosted stacks while it runs. The text must fit 400
  characters and link to the policy for the rest.

**Option B: a dialog.** A larger one-time dialog with the full summary. It
needs a new generic "deployment notice" in the board (the text comes from the
deployment, not from this repository), a place to store each user's
acknowledgment, and a release to every stack. It interrupts the user.

Reason for Option A: it is smaller, it does not interrupt, it reuses a
mechanism users have already seen, and it removes a board pull request and a
release from the path. The card on a desktop sits in the sidebar, which is
narrow, so the text stays near 160 characters. The objection route (deletion,
turning replay off) is in the email and in the policy behind the card's
button.

## Code changes, in priority order

Priority follows lead time: the items that take longest to reach users come
first.

| Priority | Repository | Change | Size | Depends on |
| --- | --- | --- | --- | --- |
| 1 | `paperclip` | #22820: work content in replays, behind the switch. Review and merge with the switch off. | Open, checks green | Review by Dotta or Devin |
| 2 | `paperclip-website` | Privacy Policy and Terms: beta section, connected-account rule, retention, no sale and no training for beta data, self-hosted wording | Medium. A draft is open. | Wording agreed by Michael and Dotta; an open draft in that repository that rewrites the Google data sections of the same page |
| 3 | `paperclip-cloud` | Sign-up line and teammate invite email | Small: copy and the height of the sign-in card. A draft is open. | Final wording |
| 4 | Announcement feed and fleet setting | The notice in the product: publish a hosted-only manifest and set `PAPERCLIP_ANNOUNCEMENTS_FEED_URL` on hosted stacks | Small, no pull request | Final wording |
| 5 | `paperclip` | README Telemetry paragraph and `doc/cloud-browser-analytics.md` | Small, docs only | None |

Count: three repositories and four pull requests. Three are open: #22820 and
the drafts for priorities 2 and 3.

Later, not needed for the switch:

- A "Data and privacy" card in organization settings (`paperclip-cloud`). It
  was cut from this plan on 2026-11-30: no promise in the policies, the email
  or the sign-up line depends on it. Without it, the Privacy Policy is the one
  lasting place for this information. A single Privacy Policy link in
  organization settings would keep it findable from inside the product.
- A lasting per-stack opt-out, if a fleet-wide setting can overwrite a setting
  made for one stack (see "Open questions").

## Work that needs no code

- **The content switch.** Set `PAPERCLIP_POSTHOG_REPLAY_WORK_CONTENT_ENABLED=1`
  for hosted stacks through the fleet's environment settings.
- **Turning replay off for one organization.** Set
  `PAPERCLIP_POSTHOG_REPLAY_ENABLED=0` on that stack and restart it
  ([Per-stack opt-out](../cloud-browser-analytics.md#per-stack-opt-out)).
- **The email to existing users.** One send from the email tool.
- **Analytics provider settings.** AI features that send data to other
  providers, and the provider's own training on customer data, stay off.
- **Saved clips.** A daily check deletes clips and screenshots saved from
  replays before they are 30 days old. The provider does not do this by
  itself. A monthly sweep is not enough: a clip saved just after a sweep would
  last almost 60 days.
- **Deletion requests.** Test one full deletion (replays, usage events, profile
  and saved clips) before the policy promises 30 days. The privacy mailbox
  must exist and be read.

## Order of work

1. **Gates, before any merge to a public surface.** Michael and Dotta agree
   the wording of the policy changes. The switch date is set.
2. **Build in parallel.** Priorities 2, 3 and 5. Merge #22820 with the
   switch off.
3. **Release.** #22820 must be in a release that every hosted stack runs.
   Production can lag `master` by days, so this sets the earliest switch date.
4. **Notice period, two days before the switch.** Publish the policies. Deploy
   the sign-up line and the invite email. Send the email. Publish the notice
   in the product.
5. **The switch.** Set it on staging. Check one ordinary company and one with
   a Google or Slack connection in a real replay. Then set it for production.
6. **After.** Handle objections and deletion requests. Keep the daily check
   on saved clips running.

## Proposed dates

The dates work back from the target. They are a proposal until the owners of
each step confirm them.

| Day | What happens |
| --- | --- |
| Tuesday, December 1 | Michael and Dotta agree the wording of the Privacy Policy and the Terms. #22820 merges with the switch off. |
| Wednesday, December 2 | A release carries #22820 to every hosted stack. The policies are published. The sign-up line and the invite email ship. The email goes to existing users. The notice in the product is published. |
| Thursday, December 3 | The switch is set on staging. One ordinary company and one with a Google or Slack connection are checked in a real replay. |
| Friday, December 4 | The switch is set for production. |

If a step slips, the switch moves with it. The two days of notice and the
checks on staging are not shortened to keep the date.

## Open questions

- **A removed Google or Slack connection.** The check in #22820 counts a
  connection in any status, also disabled and archived. Does removing a
  connection delete its row, so that the company's content shows again?
  Owner: Devin.
- **The Google data draft.** An open draft in `paperclip-website` says Google
  data is used only to carry out assigned tasks and is deleted when access
  ends. The beta section must be written on top of it and must not weaken it.
  Owner: Dotta.
- **The older terms page.** `paperclip.ing/tos` is a separate page, dated
  April 1, 2026, with an older copy of the Terms and the Privacy Policy. It
  does not describe session recordings, and the draft for priority 2 does not
  change it. The app links to it for the feedback sharing terms
  (`ui/src/pages/InstanceGeneralSettings.tsx`, `ui/src/pages/IssueDetail.tsx`).
  Whether it redirects to the current Terms or is updated is not decided.
  Owner: Dotta and Devin.
- **Self-hosted telemetry.** Whether detailed telemetry ships as an opt-in on
  the target date, and whether the default telemetry changes, is not decided.
  The README and the Terms wording depend on the answer. Owner: Michael and
  Devin.

- **Per-stack settings.** Does a later fleet-wide setting overwrite
  `PAPERCLIP_POSTHOG_REPLAY_ENABLED=0` on one stack? Owner: Devin.
- **AI feedback sharing in the policies.** The Terms and the Privacy Policy do
  not describe it today, and the wording is not written. Owner: Michael.
- **Release timing.** Can a release reach every hosted stack on Wednesday,
  December 2? Owner: Dotta and Devin.
- **The proposed dates.** Each owner confirms their day. Owner: Michael.
- **Users in the EU, the UK and Switzerland.** The consent banner was removed
  for the private beta in
  [#23333](https://github.com/paperclipai/paperclip/pull/23333). Whether these
  users need more than a notice is not decided. Owner: Michael.

## Risks

- **A policy that promises more than the product does.** Each promise in the
  policy needs a named owner for the work behind it: saved clips, deletion,
  the provider settings and the per-stack switch.
- **The notice reaches users after the switch.** The order above puts every
  notice two days before the switch. Do not set the switch early.
- **A short path to Friday.** The sign-up and policy changes are drafts, the
  README paragraph is not written, #22820 has no approving review, and the
  policy wording is not final. Any one of them can move the date.
- **No legal review.** The policy changes are written and agreed by the team.
  The parts where a legal review would matter most are the rule on who may
  read connected-account data (Privacy Policy, section 4), the content licence
  (Terms, section 7), and users in the EU, the UK and Switzerland.
- **A key pasted into a task or a document.** Typed fields are always masked.
  Text shown as work content is masked only where the redaction in #22820
  recognises a secret. The wording says "we detect", not "never".
- **Admin and database reads.** #22820 hides content in replays for a company
  with a Google or Slack connection. No code stops a person with fleet access
  from reading such a workspace another way. That part is a team rule.

## Not in this plan

- A rewrite of the content licence in the Terms, a data processing agreement,
  a public list of providers and breach notice terms. These are not decided.
- A way for a user to turn session replay off by themselves.
- Claims in the public docs about budgets and the activity log.
