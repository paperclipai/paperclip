# Manual test: mobile setup desktop nudge

Use an isolated fixture or a fresh, authorized Cloud test workspace. The preview has no dependency on a live model for these checks. Do not use a real customer's invite or API credentials.

## Mobile to desktop

1. On a phone, open a fresh test invite (or use Chromium device emulation, 390 × 844, and open the preview's `/onboarding`). Complete the account/workspace entry if using an actual test tenant. Name the first agent and click **Next**.
2. On **Connect a model**, before selecting a provider, expect **Setup is easier on desktop**. The model tiles should still be available.
3. Open **Continue on desktop**. Check the instructions say to sign in with the same account and that setup choices may need to be re-entered. Use **Copy setup link** and confirm it copies the workspace’s HTTPS tenant hostname and `/onboarding`, with no query or fragment. Cloud prefers the canonical hostname from the workspace; older tenants use the current HTTPS tenant hostname. The separate, older visual-only fixture displays a localhost link. Current Cloud code does not copy a localhost link. If clipboard is disabled, the link should be selected with a manual-copy message.
4. Open that link in a different desktop browser profile. Sign in with the same account if required. Check that it opens onboarding for the same workspace, without creating another workspace or leaving behind a provisional mobile agent. It may ask for the agent name again.
5. Repeat with the phone's ordinary browser and an email app's in-app browser. This requires an actual configured Cloud test tenant to verify real invite/sign-in behavior; the fixture covers only the app entry point and shared tenant records.

## Keep going on mobile

1. Start fresh in mobile emulation or a new mobile session. At **Connect a model**, click **Keep going here**.
2. The nudge disappears. The same model step and provider tiles remain; keyboard focus moves to the first tile. Select a provider and check the normal connection flow is available. Mobile users can also pick a model tile directly without using the banner.
3. On a wide desktop viewport or a self-hosted instance, no banner should appear.
