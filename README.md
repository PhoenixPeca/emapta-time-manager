# Emapta Time Manager

Logs into MyEmapta HCM, reads the emailed 2FA code from your mailbox over IMAP, screenshots the dashboard, and sends the screenshot to your phone with Pushover. A local control panel lets you run it, watch each step, set a schedule, and see what the robot saw when something fails.

## Run it with Docker (recommended)

Works on any machine with Docker: a Mac, a Linux server, a Raspberry Pi 4/5 (arm64), or a cloud VM.

```sh
cp .env.example .env          # then fill it in
docker compose up -d --build  # panel at http://localhost:4317
docker compose logs -f        # watch it
docker compose exec emapta-time-manager node src/cli.js   # one run from the terminal
```

- The container restarts by itself (`restart: unless-stopped`), so a schedule set in the panel keeps firing after reboots.
- Runs, screenshots and the logged-in browser session live in the `emapta-data` volume. They survive rebuilds, so later runs can skip login and 2FA. `docker compose down -v` deletes them.
- The panel is published on `127.0.0.1` only. On a remote server, reach it with `ssh -L 4317:localhost:4317 your-server`. To publish the port instead, set `PANEL_PASSWORD` in `.env` first and change the port mapping in `compose.yaml`. The panel then opens on a sign-in page.
- **Every schedule runs on Philippine time (Asia/Manila, UTC+8), whatever the host's own time zone is.** The calendar, the screenshot schedule, the weekly holiday fetch and the reminders all name the zone in code, and the panel shows every time in Manila time wherever you open it. The host only needs a correct clock (automatic time sync on); the app checks it against MyEmapta's server every 6 hours and alerts you if it is off by more than 2 minutes.
- After editing code, run `docker compose up -d --build` again.

Clock-in and clock-out are built in. By default they run as dry runs, which click nothing (see below). Screenshot runs never click anything on the dashboard.

## Run it without Docker

```sh
npm install
npx playwright install chromium
cp .env.example .env   # then fill it in
npm start              # panel at http://localhost:4317
```

Fill in `.env`:

| Key | What |
|---|---|
| `EMAPTA_USERNAME`, `EMAPTA_PASSWORD` | Your MyEmapta login |
| `IMAP_HOST`, `IMAP_PORT`, `IMAP_SECURE`, `IMAP_USER`, `IMAP_PASS` | The mailbox that receives the 2FA code |
| `CODE_EMAIL_MATCH` | Text that must appear in the code email's sender or subject (default `emapta`) |
| `CODE_REGEX` | Optional. Regex whose first group is the code, if the default guess picks the wrong number |
| `PUSHOVER_TOKEN`, `PUSHOVER_USER` | Pushover application token and your user key |
| `PANEL_PASSWORD` | Optional password for the panel. When set, the panel shows a sign-in page and the browser stays signed in for 30 days (changing the password signs everyone out). Required to use the panel from another address. Set it before exposing the port |

Use the panel's **Test** buttons next to *Code mailbox* and *Pushover* before your first run.

## Running

- **Panel:** `npm start`, then **Screenshot**. Each step's screenshot shows in the strip; click a frame to see it large.
- **Command line:** `npm run capture` runs once and prints the log (exit code 0 means it was delivered).
- **Schedule:** open **Schedule** in the panel. It defaults to weekdays at 9:00, Philippine time (the zone is fixed). It is skipped when a calendar clock action is due within 20 minutes, so it never holds the browser at clock-in time. Scheduled runs only fire while `npm start` is running.

The browser profile is kept in `data/browser-profile`, so later runs reuse the MyEmapta session and skip login and 2FA while the session stays valid. **Reset session** clears it.

## How it works

MyEmapta HCM and its login page (`identity.platform.emapta.com`) are Flutter web apps. They draw to a canvas, so there are no normal form fields. The robot switches on Flutter's accessibility tree and drives the page with real clicks and keystrokes ([src/emapta.js](src/emapta.js)):

1. Open HCM. If the session is still valid, skip straight to the dashboard.
2. Click **Log in via Emapta account**. A login popup opens.
3. Enter the username, then the password. Any "remember this device" box is ticked.
4. When a code screen appears, poll IMAP for a *new* email matching `CODE_EMAIL_MATCH` (only mail that arrived after the run started) and type the code in.
5. Wait for the HCM dashboard, take a 1440×900 screenshot, and send it to Pushover as a JPEG.

A failed run sends a short Pushover alert with the reason. It also keeps a screenshot of the screen it failed on in `data/shots/run-N/`.

## Calendar

Open the panel's **Calendar** tab (or `http://localhost:4317/#calendar`). It shows two months ahead, from today through the same date two months later (8 Dec to 8 Feb), one section per month in weeks that run Sunday to Saturday. Each month's name and weekday row stay at the top while you scroll through it. Philippine (**PH**) and Australian (**AU**) holidays come from MyEmapta's Knowledge Center.

- **Each day has an In and an Out switch.** Turn on the actions you want for that day.
- **Weekends are orange:** clocking in or out on a Saturday or Sunday isn't recommended. You can still switch one on, and the panel reminds you when you do. Neither **Weekdays** nor auto-schedule ever switches a weekend on.
- **Weekdays** turns on Monday to Friday and skips Philippine holidays. For a year whose holiday list MyEmapta hasn't published yet (January, seen from November or December), last year's holiday dates are skipped instead, so New Year's Day stays off. **Clear** turns everything off (and switches auto-schedule off, so it stays empty).
- **Auto-schedule** (switch above the calendar): every weekday with **no Philippine and no Australian holiday** gets clock-in and clock-out switched on automatically, including each new day as it enters the two-month window. Weekends and holidays are left for you to decide, unless you tick them (next point). A day you switch by hand becomes yours and auto-schedule never changes it again; **Weekdays** or **Clear** hands every day back. It fills every day in the window and runs again each day, whenever holidays are fetched, and when you switch it on. For a year whose holiday list hasn't been published yet (January, seen from November or December), it uses last year's holiday dates. Fixed-date holidays like New Year's Day and Australia Day stay off, and the calendar shows them as dashed tags. When the real list arrives, it corrects any guess either way. On a holiday it missed, the robot still never confirms Emapta's holiday question on a day you didn't switch on yourself. Safety rules: it does nothing until a holiday list has been loaded once, it never adds an action today once that action's warm-up has started, and if a day it switched on later turns out to be a holiday, it switches that day off again. Auto-filled days don't count as confirming the week, so the weekly reminder still asks you to look. A day already under way keeps its other action: once a clock-in has run, auto-schedule never switches that day's clock-out off.
- **Auto-schedule also on PH / AU holidays** (beside the clock times, while auto-schedule is on): tick a country to have auto-schedule switch on its weekday holidays like any other weekday. A day that is a holiday in both countries (Christmas Day, New Year's Day) is switched on only when both are ticked. Ticking one first lists the days it will switch on. On those days the robot answers Emapta's holiday question with **Clock In** (see *Holiday question* below), which Emapta warns may need review and cancels approved leave. Unticking switches those days off again, except a day you changed by hand or one already under way. Weekends stay off either way, and **Weekdays** still skips Philippine holidays. With auto-schedule on, it then hands the ticked holidays straight back.
- **Times** default to clock-in 6:45 AM and clock-out 4:05 PM (Asia/Manila). Change them above the calendar; they apply to every day.
- **Warm-up:** 10 minutes before each action (6:35 AM and 3:55 PM by default), a quiet screenshot run makes sure the session is valid, signing in again with an emailed code if needed. A warm-up (or any screenshot run) still going at the set time is stopped so the action starts on time. The action itself then takes about 15 seconds.
- **Missed times:** if the machine was off or asleep at the set time, the action still runs within 45 minutes. After that it's skipped, never run late.
- **Retries:** if an action fails **before anything was pressed** (Emapta didn't load, the code email was late, the app restarted mid-run), it is tried again 3 minutes later, up to 3 attempts, inside the 45 minutes. The first failures alert you at normal priority with "Trying again in 3 minutes"; the last one at your alert priority. An action that pressed the button, or may have, is **never** repeated: you get an alert to check MyEmapta instead. A rejected username or password is never retried either (to avoid locking the account).
- **Each action succeeds at most once per day.** Its result shows on the day (done, dry run, retry with its time, or failed) and can't be switched again.
- **Live lock:** scheduled actions press the real button **only when live clocking is unlocked** (`ALLOW_CLOCK_ACTIONS=yes` in `.env`, then `docker compose up -d`). While it's locked, every scheduled action runs as a dry run and the calendar says so.

**Weekly reminder.** If next week isn't confirmed, Pushover reminds you at **emergency priority** (repeats until acknowledged), with a link to the calendar:

1. Friday 8:00 PM
2. Saturday 8:00 AM, if still not confirmed
3. Sunday 8:00 AM, if still not confirmed

A week counts as confirmed once any of its days is changed in the calendar (Weekdays and Clear count too), or when you press **Confirm week**, which is for a week you want to leave as it is. A reminder missed because the machine was asleep still goes out up to 2 hours late, never later. Set `PUSHOVER_REMINDER_PRIORITY` to change the priority, and `PANEL_URL` if the panel isn't at `http://localhost:4317`.

**Holidays are fetched only two ways**, to keep traffic to MyEmapta minimal:

- **Manually:** **Refresh** in the calendar. It's refused for 10 minutes after any fetch, successful or not.
- **Automatically:** once a week, **Monday at 12:00 PM** (Manila). That's one attempt per week. If the container was off at noon or the attempt fails, last week's holidays stay and nothing is retried until the next Monday.

Each fetch is two small read-only requests, one per country. If Emapta's API answers one country with a server error, the robot asks once more after 2 seconds. If it still fails, that country keeps its previous holidays. A failed holiday fetch sends a normal-priority notification, never an emergency one.

MyEmapta only publishes the current year, so in late December the January days show no holidays until the new year's list is out.

The calendar runs inside the container, so the container has to be running (and the machine awake) at the scheduled times.

## When MyEmapta changes

The robot is built to survive Emapta's redesigns. It never looks at CSS classes, element ids, colours or layout. It reads each page the way a screen reader does: by **role** (button, text box, checkbox, dialog) and **name** (the words on or for the control), and it looks inside shadow DOM too ([src/page-agent.js](src/page-agent.js)). Restyled buttons, renamed classes or ids, a moved card, or a switch away from Flutter's own markup don't affect it.

What can still break it is new **wording** or new **addresses**. Those live in one place, the site profile ([src/site.js](src/site.js)): every button name, label and message it looks for, each with fallbacks, plus the login hosts, routes and API paths. A few looser rules help too:

- The My Shift card is found as the smallest block showing both an `IN:` and an `OUT:` time, so a renamed card title still works.
- If the "data loaded" wording changes but the page plainly shows My Shift, the run carries on and notes it.
- The login popup may move to any `*.emapta.com` address. Credentials are never typed into an address outside the list: the run stops first and says so.

The clock buttons are matched strictly on purpose (`Clock-In` / `Clock-Out`), and a press still needs **exactly one** matching button and a card state that agrees with it.

**If Emapta changes its wording**, a failed run says which entry it looked for, and saves `error-screen.json` (every button, field and text the robot could read) next to its screenshot in `data/shots/run-N/`. Add the new wording to `data/site.json`. It is tried before the built-in patterns, which stay as fallbacks, and no rebuild is needed:

```json
{
  "text": {
    "loginButton": ["sign in with emapta"],
    "clockOutButton": ["end shift"]
  },
  "loginHosts": ["login.emapta.com"]
}
```

```sh
node src/cli.js site                     # print the profile in use and check site.json
# Docker: put the file in the data volume, then restart
docker compose cp site.json emapta-time-manager:/app/data/site.json
docker compose restart && docker compose exec emapta-time-manager node src/cli.js site
```

Patterns are case-insensitive regular expressions. An invalid pattern or unknown key is reported and ignored, never fatal. Do a dry run after any change to the clock-button wording.

## Production deployment

The app is one container with a volume. What matters in production is that it is **always on**, its **clock is right**, and **you hear about failures**.

**Host**

- Run it on a machine that never sleeps: a small Linux VM or a home server. A laptop that sleeps at 6:45 AM misses the clock-in (the 45-minute grace and retries cover short naps only). Docker Desktop on a Mac pauses with the Mac.
- Turn on automatic time sync (NTP; on by default on most Linux VMs). Schedules are only as right as the host clock. The app compares it with MyEmapta's server every 6 hours, alerts you if it is more than 2 minutes off, and reports it on `/healthz`.
- The host's time zone doesn't matter: every schedule is pinned to Asia/Manila in code.
- Where the host is matters to Emapta, though: a sign-in from a new country or a data-centre IP may get extra checks or a security email. A host in the Philippines (or your usual network) is the least surprising.

**Deploy**

```sh
cp .env.example .env        # fill in; chmod 600 .env
docker compose up -d --build
docker compose logs -f      # the first lines show Manila time, the server's UTC time and which settings are missing
curl -s localhost:4317/healthz
```

- Do one supervised **Screenshot** and one **Dry-run clock-in** from the panel before turning on live clocking.
- Turn on live clocking only when the dry runs pass: `ALLOW_CLOCK_ACTIONS=yes` in `.env`, then `docker compose up -d`.
- Redeploy outside the clock windows (6:35–7:30 AM and 3:55–4:50 PM by default). A stop waits up to 75 s for a run in progress; an action cut off before the press is retried after the restart, and one cut off after it alerts you.
- Back up the `emapta-data` volume if you want to keep the session and history; losing it only means one fresh sign-in.

**Monitor**

- **Chrome is checked, not just the panel.** Every 30 minutes (never during a run or within 20 minutes of a clock action) a throwaway headless Chromium starts, runs JavaScript, paints and reads back a test image, then opens the MyEmapta address. It uses a blank profile, so the signed-in session is never touched. The panel's Connections list shows the result, with a **Test** button to check now.
- `GET /healthz` returns 503 when the scheduler loop has stopped ticking or Chrome has failed two checks in a row. MyEmapta being unreachable or low disk space are reported and alerted but don't count: a restart can't fix them.
- **Self-healing:** the container health check (`src/healthcheck.js`, every 30 s) restarts the app after about 2 minutes of being unhealthy. It asks the app to stop gracefully and kills it if it's hung, and compose's restart policy brings it back. It never restarts during a run. It restarts at most 3 times an hour; after that it leaves the container running, marked unhealthy, and alerts you. Each restart sends a Pushover note.
- Point an external uptime monitor at `/healthz` (through your SSH tunnel or reverse proxy) to hear about a dead host, which the app itself can't report.
- Set `PUSHOVER_ALERT_PRIORITY=2` if a failed clock-in must wake you (emergency alerts repeat until acknowledged).

**Security**

- The panel can press the real clock-in button. Keep it on `127.0.0.1` and reach it over SSH (`ssh -L 4317:localhost:4317 your-server`). If you publish it, set `PANEL_PASSWORD` and put it behind HTTPS (a reverse proxy): over plain HTTP the password and the session cookie cross the network in the clear. After 5 wrong passwords an address is locked out for 30 s, doubling up to 15 min. Sessions are signed with a key kept in `data/panel-secret`; deleting that file signs everyone out.
- **Reset app** (panel rail) deletes everything the app has stored: runs, logs, screenshots, the calendar and its times, schedule settings, holidays and the MyEmapta browser session. It keeps `.env`, `data/site.json` and the panel sign-in key, and is refused while a run is in progress. You must type RESET to confirm.
- **Publishing the panel on the internet:**
  1. Put it behind an HTTPS reverse proxy that passes the original `Host` header (nginx `proxy_set_header Host $host;`, and the same for `X-Forwarded-For` and `X-Forwarded-Proto`).
  2. Set `TRUST_PROXY=1`. Session cookies are then `Secure`, HSTS is sent, and sign-in limits apply per real client.
  3. Use a long random `PANEL_PASSWORD` (the app warns under 12 characters).
  4. Keep the container port bound to `127.0.0.1` so only the proxy can reach it.
- What a visitor sees without signing in: a plain "Sign in" page that names neither the app nor the site, and `/healthz` answering only `{"ok":true}`. Everything else (the panel, its styles and scripts, screenshots, the API) needs a session.
- Sign-in limits: after 5 wrong passwords an address is locked out for 30 s, doubling up to 15 min; after 20 wrong passwords from any mix of addresses, everyone waits a minute, doubling up to 15 min. During an attack that can lock you out briefly too, but it can't let a guess through.
- Signing out clears this browser's session. To sign out every browser (say, a lost laptop), change `PANEL_PASSWORD` and restart, or delete `data/panel-secret`.
- The panel refuses changes from other websites (cross-site requests, DNS rebinding) and can't be framed. Without `PANEL_PASSWORD` it only answers requests addressed to `localhost`.
- `.env` holds your Emapta, mailbox and Pushover secrets in plain text; keep it `chmod 600` and out of backups you share. The browser profile in the volume holds a live Emapta session: treat the volume as a credential.

**Risks to know**

| Risk | What happens | What the app does |
| --- | --- | --- |
| Emapta changes its login or dashboard | Runs fail to find fields or the My Shift card | Fails with a screenshot of the screen and an alert; never clicks blind |
| Code email late or mailbox down | Sign-in can't finish | A valid saved session needs no mailbox; otherwise retried, then alerted |
| Session expires overnight | The 6:45 run must sign in again | The warm-up at 6:35 signs in first |
| Host asleep, off or rebooting | Action missed | Runs late within 45 min; cut-off runs are reconciled on start |
| Button pressed but no confirmation | Unknown whether it was recorded | Never pressed twice; alert says to check MyEmapta |
| Host clock wrong | Actions at the wrong time | Clock check alert; `/healthz` shows the skew |
| Automated clocking breaks a policy | Account or HR consequences | Out of the app's hands: confirm it's allowed |

## Disk use

Nothing grows without bound:

- **Runs, logs and screenshots older than 14 days, and calendar days older than 14 days, are deleted every day**: at startup, then just after midnight (Manila). A run in progress is never touched.
- **Chrome:** its page cache is capped at 64 MB. If all of its caches together pass 150 MB, they're cleared during the daily cleanup and refill from the site as needed. Crash reports are turned off and any that appear are deleted, as are temp folders left by a browser that crashed. **The signed-in session (cookies and site storage) is never cleared**, so the cleanup never means a new 2FA sign-in.
- **Container logs** are capped at three compressed 10 MB files (`compose.yaml`).
- Free disk space is checked every 10 minutes; under 500 MB you get an alert (once a day).
- Old images from rebuilds live on the host, outside the app's reach: run `docker image prune` now and then after `docker compose up -d --build`.

## Run history

- **Delete one run:** select it and click **Delete** next to its status line.
- **Delete everything:** click **Clear** at the top of the run list.

Both ask first and also delete that run's screenshots. A run still in progress is never deleted. Run numbers keep counting after a clear, so a number in an old Pushover notification never matches a newer run.

Panel runs and command-line runs share one history (`data/runs.json` in the volume). A command-line run shows up in an open panel as it happens. Only one run can be in progress at a time: a second one, from either side, is refused with "Run N is already in progress".

## Clock-in and clock-out (My Shift)

The robot can press the **Clock-In** or **Clock-Out** button on the dashboard's My Shift card. MyEmapta is a production attendance system, so this is locked down:

- **Dry run (the default).** Logs in, reads My Shift (IN / OUT times and the button's label), checks the action fits the current state, and marks the button it would press in the screenshot. Nothing is clicked.
- **Live.** Presses the button once. It needs **both** `--live` (or the panel's red button) **and** `ALLOW_CLOCK_ACTIONS=yes` in the environment. Without that variable, live requests are refused before anything starts.

Before pressing, a live run checks the card:

| Action | Presses only when | Otherwise |
|---|---|---|
| clock-out | IN has a time, OUT is `--`, and the button reads "Clock-Out…" | already clocked out: reports it and does nothing. Not clocked in: stops |
| clock-in | IN is `--` and the button reads "Clock-In…" | already clocked in: reports it and does nothing |

**Inside the clock windows** (around shift start and end) Emapta hides the IN/OUT row and shows only a prompt ("It's time to start your shift") and one large button. Then the button is the state: Emapta offers Clock-In only before you clock in, and Clock-Out only after. A clock-in run that finds only a Clock-Out button reports "already clocked in"; a clock-out run that finds only a Clock-In button stops. "Shift Completed" means both are done.

After pressing, it waits up to 45 seconds for proof: the new time on the card, or (when no times are shown and no dialog is open) the card moving on: offering Clock-Out after a clock-in, or saying the shift is completed after a clock-out. A button that only disappears is not proof.

- **Saving dialog:** after either press Emapta shows "Clocking In…" or "Clocking Out…" with "Please do not reload or exit this page" (announced by Flutter only as "Alert"). A dialog with no buttons has nothing to answer, so the robot waits it out (up to 2 minutes) without touching or closing the page, unless the dialog reports an error.
- **Confirmation dialog:** it answers a dialog with buttons only if the dialog is clearly about this action. Any other dialog with buttons stops the run without an answer.
- **Holiday question:** on a day My Shift marks as a holiday, pressing Clock-in brings up "Start a shift on a Holiday?" (Cancel | Clock In). Emapta warns that clocking in may need review and cancels approved leave requests, and Flutter announces the dialog only as "Alert". The robot recognises it by its two buttons on a holiday card. It answers **Clock In** only when a person chose to work the holiday: a calendar day you switched on by hand, a run you started from the panel or the command line, or a holiday whose country you ticked under *Auto-schedule also on* (every holiday that day must be ticked). Days auto-schedule filled keep that answer after you switch auto-schedule off, as they keep their switches. Otherwise the day was switched on by auto-schedule or **Weekdays** as a working day, so the holiday list missed the holiday and nobody chose to work it. The robot then leaves the question unanswered and alerts you with the reason, and nothing is clocked in. A dry run on a holiday says which of the two the robot would do.
- **Never presses twice:** if the time never appears, it stops and tells you to check MyEmapta. A scheduled retry is skipped whenever the button was pressed.
- **Notifications:** live results and failures go to Pushover at high priority, and failures say whether the button was pressed.

### Commands

```sh
# Dry runs (safe, any time)
docker compose exec emapta-time-manager node src/cli.js clock-out
docker compose exec emapta-time-manager node src/cli.js clock-in

# LIVE: really presses the button
docker compose exec -e ALLOW_CLOCK_ACTIONS=yes emapta-time-manager node src/cli.js clock-out --live
docker compose exec -e ALLOW_CLOCK_ACTIONS=yes emapta-time-manager node src/cli.js clock-in --live
```

Passing `-e ALLOW_CLOCK_ACTIONS=yes` on the one command unlocks that command only. The panel stays locked.

**In the panel**, the My Shift row has **Dry-run clock-in** and **Dry-run clock-out**. The red **Clock in** and **Clock out** buttons appear only when the server runs with `ALLOW_CLOCK_ACTIONS=yes` in `.env` (then `docker compose up -d`). Each asks for confirmation.

`npm test` runs the offline safety tests. They use a fake page and prove that dry runs never click and that live mode refuses without the lock.

## Browser identity

Every page the robot opens, including Emapta's login popup, presents as the current stable Google Chrome on Windows 11 Pro (64-bit), like an office PC. These all agree with each other:

- the User-Agent: `Mozilla/5.0 (Windows NT 10.0; Win64; x64) … Chrome/159.0.0.0 Safari/537.36`. Windows 11 still reports "NT 10.0", as real Chrome does.
- Client Hints: brand "Google Chrome", platform "Windows", platform version 19.0.0 (Windows 11), x86, 64-bit
- `navigator.platform` (`Win32`), language `en-US`, and time zone `Asia/Manila`

The Chrome version is looked up once a day from Google's public version-history service and cached in `data/chrome-version.json`. If that service can't be reached, the last known version is used. Set `CHROME_VERSION` in `.env` to pin a version.

This changes what the browser says about itself. It doesn't change the network: Emapta still sees the IP address of the machine the container runs on.

## Adding logic after login

[src/after-login.js](src/after-login.js) runs once the dashboard is reached. It gets the Playwright `page` and returns the image and message to deliver. Time-in and time-out will go here in the next phase; today it only takes the screenshot.

## When Emapta fails to load

Emapta's API sometimes fails to load the dashboard. You see "Some data failed to load", "Unable to fetch data" on My Shift, or a "Something went wrong" dialog. The robot treats the dashboard as loaded only when:

- My Shift shows its IN/OUT row,
- the Attendance card has data,
- and no error message is on screen.

If a run fails, the robot runs the whole pipeline again, up to **3 attempts**:

1. **Attempt 1:** the normal run, using the saved session.
2. **Attempt 2:** a fresh browser with the same saved session (about 15 seconds).
3. **Attempt 3:** the saved session is **reset first**, so Emapta authenticates from scratch with username, password and a new 2FA code (about 45 seconds).

If attempt 3 also fails, the run fails and you get a **high-priority** Pushover alert with the last failure screenshot attached. Set `PUSHOVER_ALERT_PRIORITY=2` for emergency alerts that repeat every minute until you acknowledge them.

These failures are retried: the dashboard data not loading, a login or code-email timeout, and a 2FA code Emapta didn't take. These are never retried:

- Emapta rejecting the username or password, since repeated tries could lock the account.
- Missing settings.
- The safety refusals.
- Anything after a clock button was pressed.

Every failed attempt's screenshot is kept in the run (`attempt-1-failed.png` and so on).

Clock-in and clock-out only happen after a fully loaded dashboard. If the data never loads, the button is never pressed.

To check this behaviour without waiting for a real outage, `SIMULATE_DASHBOARD_FAILURES=N` blocks the dashboard's read-only data requests in the robot's own browser for the first N attempts:

```sh
docker compose exec -e SIMULATE_DASHBOARD_FAILURES=2 emapta-time-manager node src/cli.js --no-notify
```

## Troubleshooting

- **"Emapta did not accept the password / 2FA code"**: open that run in the panel and click the red frame to see Emapta's own message.
- **"No code email arrived"**: check `CODE_EMAIL_MATCH` against the real email's sender and subject, and confirm the mailbox folder (`IMAP_MAILBOX`).
- **Login screens changed**: outside Docker, set `HEADLESS=false` in `.env` and run `npm run capture` to watch the browser.
- **"Typing into the username field did not take; reloading the login page"** in the log is normal. Emapta's Flutter login sometimes ignores the first keystrokes, so the robot reloads it and tries again.
