# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Stack

Delegated: Node.js (ESM) + Playwright for browser automation, imapflow/mailparser for IMAP, Express for a localhost control panel served as plain HTML/CSS/JS (no build step), node-cron for scheduling. Chosen because the core job is headless browser automation and the UI is a single local operator page.

## Users

One operator (the account owner) running the tool on their own Mac. They want a hands-off look at their MyEmapta HCM dashboard without logging in through Emapta SSO and email 2FA themselves.

## Product Purpose

MyEmapta HCM is where the operator logs their work time-in and time-out. The end goal is to automate those time-in/time-out actions. The current phase is setup only: no time action is ever performed. The tool logs into MyEmapta HCM (https://hcm.my.emapta.com), reads the emailed 2FA code from the operator's IMAP mailbox, enters it, screenshots the dashboard, and sends the screenshot as a Pushover notification. Success means a run finishes unattended and the screenshot arrives on the phone. More logic will run after login later; for now the screenshot is the deliverable.

## Operating Context

- MyEmapta HCM is a Flutter web app. Login opens a popup on identity.platform.emapta.com (OAuth PKCE): username → Continue → password → emailed code.
- 2FA codes come by email to an IMAP mailbox on a non-Gmail, non-M365 host, configured by host, port and TLS.
- Runs on demand from the control panel, or on an optional cron schedule.
- Ships as a Docker container (Playwright base image) so it can run on any host; data and the browser session persist in a volume.
- Delivery: Pushover (message + image attachment, ≤ 5 MB).

## Capabilities and Constraints

- Secrets (Emapta login, IMAP login, Pushover keys) live in `.env` and are never shown in the UI.
- The session is reused where possible to avoid triggering 2FA on every run.
- Each run keeps a step log and debug screenshots so a broken selector can be diagnosed.
- Phase 1 (done): screenshot after login.
- Phase 2 (built, not yet run live): clock-in / clock-out on the My Shift card. Rehearsal by default (clicks nothing); live needs both an explicit live request and ALLOW_CLOCK_ACTIONS=yes. Triggered manually for now.
- Target times (for the later schedule): clock-in by 7:00 AM (ideally 6:45 AM), clock-out after 4:00 PM (ideally 4:05 PM), Monday to Friday, Asia/Manila.
- Clock calendar (built): today + 14 days, per-day In/Out switches, PH and AU holidays from MyEmapta's Knowledge Center, warm-up 10 min before each action, 45-min grace for missed times, failures before any press retried up to 3 attempts inside the grace, never a second press. Scheduled actions are live only when ALLOW_CLOCK_ACTIONS=yes; otherwise rehearsals.
- All schedules run on Asia/Manila regardless of the host's time zone; the panel shows Manila time.
- Loosely coupled to Emapta's pages: controls are read by accessibility role and name (never classes, ids or colours); all wording, hosts and routes live in a site profile that `data/site.json` can extend without a rebuild.

## Product Principles

1. Unattended first: every step has a timeout and a clear failure reason.
2. Show the evidence: the operator sees what the robot saw (screenshots per step).
3. Secrets stay on disk, out of the browser UI.
4. Built so the post-login step can grow into real logic later.
