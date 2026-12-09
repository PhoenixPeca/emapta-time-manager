import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { config, DATA_DIR, RUNS_FILE, SHOTS_DIR, PROFILE_DIR } from './config.js';
import { launch, reachDashboard, readScreen } from './emapta.js';
import { mailboxCursor, waitForCode } from './imap.js';
import { sendPushover } from './pushover.js';
import { afterLogin } from './after-login.js';
import { ACTIONS, liveAllowed, runShiftAction } from './shift.js';
import { collectHolidays, loadHolidays, markFetchAttempt } from './holidays.js';
import { autoVerdict, loadPlan } from './clockplan.js';
import { site } from './site.js';

export const STEPS = [
  { key: 'open', label: 'Open HCM' },
  { key: 'username', label: 'Username' },
  { key: 'password', label: 'Password' },
  { key: 'code', label: '2FA code' },
  { key: 'dashboard', label: 'Dashboard' },
  { key: 'shift', label: 'My Shift' },
  { key: 'notify', label: 'Pushover' },
];
const KEEP_RUNS = 100;

export const events = new EventEmitter();
let current = null;

// The run list on disk is the single source of truth. The panel server and command-line runs
// (`docker compose exec ... node src/cli.js`) are separate processes; each reads and writes the
// file instead of keeping its own copy, so neither can overwrite the other's runs.
const LOCK_FILE = path.join(DATA_DIR, 'run.lock');
const COUNTER_FILE = path.join(DATA_DIR, 'last-run-id.json');

// No run may outlive this: two full sign-ins (the last attempt re-authenticates after a session
// reset), plus quick attempts and delivery. The watchdog stops a run at this point, and a hard
// stop shortly after ends it even if something inside never returns.
export const RUN_BUDGET_MS = 2 * (config.emapta.loginTimeoutMs + config.imap.timeoutMs) + 3 * 75000 + 120000;
const HARD_STOP_GRACE_MS = 90000;
// A lock older than any run can be is stale even if its process id is alive again.
const LOCK_STALE_MS = RUN_BUDGET_MS + HARD_STOP_GRACE_MS + 60000;
// Identifies this process in the lock. After a container restart the new server usually gets the
// same PID as the old one (PID 1 is the init); without this, the old lock would look like ours
// and every run (including clock actions) would be refused as "already in progress".
const PROCESS_TOKEN = crypto.randomUUID();
export let lastOwnWrite = 0;

function readDisk() {
  try {
    return JSON.parse(fs.readFileSync(RUNS_FILE, 'utf8'));
  } catch {
    return [];
  }
}

function writeDisk(list) {
  const tmp = `${RUNS_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(list, null, 2));
  fs.renameSync(tmp, RUNS_FILE);
  lastOwnWrite = fs.statSync(RUNS_FILE).mtimeMs;
}

/** Who holds the run lock, if anyone (a live process that took it less than 15 minutes ago). */
function lockOwner() {
  try {
    const lock = JSON.parse(fs.readFileSync(LOCK_FILE, 'utf8'));
    if (Date.now() - lock.at > LOCK_STALE_MS) return null;
    if (lock.pid === process.pid && lock.token !== PROCESS_TOKEN) return null;
    process.kill(lock.pid, 0);
    return lock;
  } catch {
    return null;
  }
}

function takeLock(runId) {
  const owner = lockOwner();
  if (owner && !(owner.pid === process.pid && current)) {
    throw Object.assign(new Error(`Run ${owner.runId} is already in progress`), { code: 'BUSY' });
  }
  fs.writeFileSync(LOCK_FILE, JSON.stringify({ pid: process.pid, token: PROCESS_TOKEN, runId, at: Date.now() }));
}

function releaseLock(runId) {
  const owner = lockOwner();
  if (!owner || (owner.pid === process.pid && owner.runId === runId)) fs.rmSync(LOCK_FILE, { force: true });
}

function list() {
  const runs = readDisk();
  if (current) {
    const i = runs.findIndex((r) => r.id === current.id);
    if (i >= 0) runs[i] = current;
    else runs.push(current);
  }
  const owner = lockOwner();
  for (const r of runs) {
    // A run marked running whose process is gone was interrupted.
    if (r.status === 'running' && r !== current && owner?.runId !== r.id) {
      Object.assign(r, { status: 'failed', error: 'Interrupted (process stopped)' });
    }
  }
  return runs.sort((x, y) => y.id - x.id);
}

function persist() {
  writeDisk(list().slice(0, KEEP_RUNS));
}

function prune() {
  const keep = new Set(list().slice(0, KEEP_RUNS).map((r) => `run-${r.id}`));
  for (const dir of fs.readdirSync(SHOTS_DIR)) {
    if (dir.startsWith('run-') && !keep.has(dir)) fs.rmSync(path.join(SHOTS_DIR, dir), { recursive: true, force: true });
  }
}

export const listRuns = () => list();
export const getRun = (id) => list().find((r) => r.id === Number(id));

// Run numbers keep counting after history is cleared, so a number in an old notification
// never points at a newer run.
function lastId() {
  let saved = 0;
  try {
    saved = JSON.parse(fs.readFileSync(COUNTER_FILE, 'utf8')).lastId || 0;
  } catch {
    /* first use */
  }
  return Math.max(saved, ...list().map((r) => r.id), 0);
}

function removeShots(id) {
  fs.rmSync(path.join(SHOTS_DIR, `run-${id}`), { recursive: true, force: true });
}

const inProgress = (r) => r.status === 'running';

/** Delete one finished run and its screenshots. */
export function deleteRun(id) {
  const runs = list();
  const run = runs.find((r) => r.id === Number(id));
  if (!run) throw Object.assign(new Error('No such run'), { code: 'NOT_FOUND' });
  if (inProgress(run)) throw Object.assign(new Error('That run is still in progress'), { code: 'BUSY' });
  fs.writeFileSync(COUNTER_FILE, JSON.stringify({ lastId: lastId() }));
  writeDisk(runs.filter((r) => r.id !== run.id));
  removeShots(run.id);
  events.emit('history', { deleted: [run.id] });
  return run.id;
}

/** Delete every finished run (a run in progress is kept). */
export function clearRuns() {
  const runs = list();
  fs.writeFileSync(COUNTER_FILE, JSON.stringify({ lastId: lastId() }));
  const gone = runs.filter((r) => !inProgress(r)).map((r) => r.id);
  for (const id of gone) removeShots(id);
  writeDisk(runs.filter(inProgress));
  events.emit('history', { deleted: gone });
  return gone.length;
}

/**
 * Delete finished runs (with their logs and screenshots) that ended before `cutoffMs`, and any
 * leftover screenshot folder of a run no longer listed that is that old. A run in progress is
 * never touched. Returns the ids removed.
 */
export function pruneRuns(cutoffMs) {
  const runs = list();
  const old = (r) => !inProgress(r) && Date.parse(r.endedAt || r.startedAt) < cutoffMs;
  const gone = runs.filter(old).map((r) => r.id);
  if (gone.length) {
    fs.writeFileSync(COUNTER_FILE, JSON.stringify({ lastId: lastId() }));
    writeDisk(runs.filter((r) => !old(r)));
    for (const id of gone) removeShots(id);
    events.emit('history', { deleted: gone });
  }
  const listed = new Set(runs.filter((r) => !old(r)).map((r) => r.id));
  let names = [];
  try {
    names = fs.readdirSync(SHOTS_DIR);
  } catch {
    /* no screenshots yet */
  }
  for (const name of names) {
    const m = /^run-(\d+)$/.exec(name);
    if (!m || listed.has(Number(m[1]))) continue;
    const dir = path.join(SHOTS_DIR, name);
    if (fs.statSync(dir).mtimeMs < cutoffMs) fs.rmSync(dir, { recursive: true, force: true });
  }
  return gone;
}

/** True while a run is going on in this process or in another one (panel or command line). */
export const isRunning = () => Boolean(current) || Boolean(lockOwner());

/** The run in progress in this process, if any (not runs in other processes). */
export const currentRun = () => current;

let abortCurrent = null;
/**
 * Stop this process's run in progress: closes its browser and ends its code wait. A clock action
 * is never stopped this way before its press decision; the run fails with `reason`.
 * @returns {boolean} whether there was a run to stop
 */
export function abortRun(reason) {
  if (!current || !abortCurrent) return false;
  abortCurrent(reason);
  return true;
}

/** Resolve once this process has no run in progress, or after `ms`. */
export function waitForIdle(ms) {
  if (!current) return Promise.resolve(true);
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      events.off('idle', done);
      resolve(true);
    };
    const timer = setTimeout(() => {
      events.off('idle', done);
      resolve(false);
    }, ms);
    events.on('idle', done);
  });
}

/**
 * Whether Emapta's "Start a shift on a Holiday?" may be answered Clock In, and why (for the log
 * and the alert). Yes when a person chose to work it: a run started from the panel or the command
 * line, a calendar day switched on by hand, or a day whose every holiday is from a country ticked
 * for auto-schedule to work (still so after auto-schedule is switched off: the days it filled stay
 * as they are). Otherwise no: auto-schedule and Weekdays switch on only days the holiday list
 * calls working days, so a holiday on one of those is one the list missed, and nobody chose to
 * work it.
 * @returns {{ confirm: boolean, why: string }}
 */
export function holidayAnswer(run, { plan = loadPlan, holidays = loadHolidays } = {}) {
  if (!run.calendar) return { confirm: true, why: 'this clock-in was started by hand' };
  try {
    const p = plan();
    const date = run.calendar.date;
    if (p.days?.[date]?.manual === true) return { confirm: true, why: 'this day was switched on by hand' };
    if (p.autoHolidays?.length) {
      const verdict = autoVerdict(date, holidays(), p.autoHolidays);
      const worked = [...new Set((verdict.holidays || []).map((h) => h.country))];
      if (verdict.working && worked.length) return { confirm: true, why: `auto-schedule is set to work ${worked.join(' and ')} holidays` };
    }
  } catch {
    // Unreadable calendar or holidays: nobody's choice can be shown, so the question is left.
  }
  return { confirm: false, why: 'this day was not switched on by hand, and auto-schedule is not set to work this holiday' };
}

// Kept by a full reset: the panel's sign-in key (so you stay signed in) and a hand-written
// site profile (adapter settings, not data). Everything else in data/ is removed.
export const KEEP_ON_RESET = new Set(['panel-secret', 'site.json']);

/**
 * Erase everything the app has stored: runs, logs, screenshots, the clock calendar and its times,
 * schedule settings, holidays, reminders and the MyEmapta browser session. Run ids start at 1
 * again. Refused while a run is in progress (here or from the command line).
 * @returns {string[]} the names removed from the data folder
 */
export function resetApp() {
  if (isRunning()) throw Object.assign(new Error('A run is in progress. Wait for it to finish, then reset.'), { code: 'BUSY' });
  const ids = list().map((r) => r.id);
  const removed = [];
  for (const name of fs.readdirSync(DATA_DIR)) {
    if (KEEP_ON_RESET.has(name)) continue;
    fs.rmSync(path.join(DATA_DIR, name), { recursive: true, force: true });
    removed.push(name);
  }
  fs.mkdirSync(SHOTS_DIR, { recursive: true });
  events.emit('history', { deleted: ids });
  return removed;
}

export function resetSession() {
  if (isRunning()) throw new Error('A run is in progress');
  fs.rmSync(PROFILE_DIR, { recursive: true, force: true });
}

/**
 * @param {string} trigger
 * @param {{ notify?: boolean, action?: 'capture'|'clock-in'|'clock-out'|'holidays', live?: boolean, label?: string,
 *   maxAttempts?: number, retryNote?: () => string|null, calendar?: object }} opts
 *   action defaults to 'capture'. Clock actions are rehearsals unless live is true AND
 *   ALLOW_CLOCK_ACTIONS=yes; a live request without that env flag is refused before anything starts.
 *   retryNote is asked on a retryable failure for a line like "Trying again at 6:52 AM"; when it
 *   returns one, the alert is sent at normal priority with that line, since this is not final.
 */
export function startRun(trigger = 'manual', { notify = true, action = 'capture', live = false, label = null, maxAttempts = 3, retryNote = null, calendar = null } = {}) {
  if (current) throw Object.assign(new Error(`Run ${current.id} is already in progress`), { code: 'BUSY' });
  if (!['capture', 'holidays'].includes(action) && !ACTIONS[action]) throw Object.assign(new Error(`Unknown action "${action}"`), { code: 'BAD' });
  if (live && !ACTIONS[action]) live = false;
  if (action === 'holidays') notify = false;
  if (live && !liveAllowed()) {
    throw Object.assign(new Error('Live clock actions are locked. Set ALLOW_CLOCK_ACTIONS=yes to unlock them.'), { code: 'LOCKED' });
  }
  const id = lastId() + 1;
  takeLock(id);
  const run = {
    id,
    trigger,
    action,
    label,
    mode: !ACTIONS[action] ? action : live ? 'live' : 'rehearsal',
    calendar,
    clicked: false,
    status: 'running',
    startedAt: new Date().toISOString(),
    endedAt: null,
    sessionReused: false,
    error: null,
    shot: null,
    steps: STEPS.map((s) => ({ ...s, status: 'pending', detail: null, startedAt: null, endedAt: null, shot: null })),
    log: [],
  };
  current = run;
  emit();
  // Hard stop: if the run is somehow still going well past its budget (a call that ignored the
  // watchdog), end it here so the lock is released and scheduled clock actions can run again.
  let hardTimer;
  const hardStop = new Promise((resolve) => {
    hardTimer = setTimeout(() => {
      abortCurrent?.('Run did not stop after its time limit');
      Object.assign(run, { status: 'failed', error: run.error || `Run was force-stopped after ${Math.round((RUN_BUDGET_MS + HARD_STOP_GRACE_MS) / 60000)} minutes` });
      run.endedAt ||= new Date().toISOString();
      console.error(`Run ${run.id} force-stopped`);
      resolve(run);
    }, RUN_BUDGET_MS + HARD_STOP_GRACE_MS);
    hardTimer.unref?.();
  });
  const promise = Promise.race([execute(run, { notify, action, live, label, maxAttempts, retryNote }), hardStop]).finally(() => {
    clearTimeout(hardTimer);
    abortCurrent = null;
    persist();
    current = null;
    releaseLock(run.id);
    try {
      prune();
    } catch (e) {
      console.error(`Could not prune old screenshots: ${e.message}`);
    }
    events.emit('run', run);
    events.emit('idle');
  });
  return { run, promise };
}

function emit() {
  persist();
  if (current) events.emit('run', current);
}

/**
 * Whether a failed attempt should be retried. Never retried: Emapta rejecting the username or
 * password (retrying risks locking the account), missing configuration, or the safety refusals.
 */
export function isRetryable(err) {
  if (err.fatal) return false;
  if (err.step === 'username' || err.step === 'password') return false;
  if (/not set|not configured|Refusing/i.test(err.message)) return false;
  return true;
}

/**
 * TEST ONLY (SIMULATE_DASHBOARD_FAILURES=N): block the dashboard's read-only data requests in
 * this browser for the first N attempts, reproducing Emapta's "Some data failed to load" screen.
 * Only GET requests to the time-and-attendance and leave-management APIs are blocked.
 */
async function simulateDashboardFailure(ctx, note) {
  note('TEST: simulating an Emapta data outage for this attempt');
  const api = new URL(site.apiOrigin).host.replace(/\./g, '\\.');
  await ctx.route(new RegExp(`${api}/(time-and-attendance|leave-management)/`), (route) =>
    route.request().method() === 'GET' ? route.abort('failed') : route.continue(),
  );
}

async function execute(run, { notify = true, action = 'capture', live = false, label = null, maxAttempts = 3, retryNote = null } = {}) {
  const dir = path.join(SHOTS_DIR, `run-${run.id}`);
  fs.mkdirSync(dir, { recursive: true });
  const rel = (f) => `/shots/run-${run.id}/${f}`;

  const note = (msg) => {
    run.log.push({ at: new Date().toISOString(), msg });
    emit();
  };
  const step = (key, status, detail) => {
    const s = run.steps.find((x) => x.key === key);
    if (!s) return;
    if (status === 'active' && !s.startedAt) s.startedAt = new Date().toISOString();
    if (['done', 'failed', 'skipped'].includes(status)) s.endedAt = new Date().toISOString();
    s.status = status;
    if (detail !== undefined) s.detail = detail;
    note(`${s.label}: ${detail || status}`);
  };
  const shot = async (key, page) => {
    const file = `${key}.png`;
    try {
      await page.screenshot({ path: path.join(dir, file) });
      const s = run.steps.find((x) => x.key === key);
      if (s) s.shot = rel(file);
      else run.errorShot = rel(file);
      emit();
    } catch {
      /* page may have closed mid-capture */
    }
  };

  // Everything the robot could read on a page (buttons, fields, text; never field contents or
  // query strings). Saved next to the failure screenshot: when Emapta changes its wording, this
  // shows the new names to put in data/site.json.
  const saveScreen = async (file, page) => {
    if (!page || page.isClosed()) return;
    try {
      const s = await readScreen(page);
      const dump = {
        url: s.url.split(/[?#]/)[0] + (s.url.includes('#') ? `#${s.url.split('#')[1].split('?')[0]}` : ''),
        buttons: s.buttons.map((b) => b.text),
        fields: s.fields.map((f) => ({ label: f.label, type: f.type })),
        checkboxes: s.checks.map((c) => c.text),
        texts: s.texts,
      };
      fs.writeFileSync(path.join(dir, file), JSON.stringify(dump, null, 2));
      run.screenDump = rel(file);
    } catch {
      /* page closed mid-read */
    }
  };

  if (label) note(label);
  let ctx;
  // Watchdog: no run may outlive its total budget. Closing the browser aborts any stuck browser
  // call, and the code wait checks the same flag. abortRun() uses the same path.
  const budgetMs = RUN_BUDGET_MS;
  let stopReason = null;
  const stop = (reason) => {
    if (stopReason) return;
    stopReason = reason;
    note(reason);
    ctx?.close().catch(() => {});
  };
  abortCurrent = stop;
  const stopped = () => Boolean(stopReason);
  const watchdog = setTimeout(() => stop(`Run exceeded ${Math.round(budgetMs / 60000)} minutes; stopping it`), budgetMs);
  const relaunch = async () => {
    await ctx?.close().catch(() => {});
    if (stopReason) throw new Error(stopReason);
    ctx = await launch(() => {});
    if (stopReason) await ctx.close().catch(() => {});
    return ctx;
  };
  try {
    // The mailbox position is taken before a code can be requested, so older codes are never
    // used. The mailbox is only needed if Emapta asks for a code: if it cannot be opened now, a
    // run with a valid saved session still goes ahead.
    let cursor = null;
    let imapError = null;
    const markMailbox = async () => {
      if (!config.imap.host) return;
      try {
        cursor = await mailboxCursor();
        imapError = null;
      } catch (e) {
        imapError = e.message;
        note(`Mailbox could not be opened (${e.message}); continuing, it is only needed if Emapta asks for a code`);
      }
    };
    const io = {
      step,
      shot,
      note,
      getCode: async (resend) => {
        if (!config.imap.host) throw new Error('Emapta asked for a code but IMAP is not configured');
        if (!cursor) throw new Error(`Emapta asked for a code but the mailbox could not be opened: ${imapError || 'unknown error'}`);
        const found = await waitForCode(cursor, note, resend, stopped);
        // Later code waits in this run only look at newer mail, so a code is never entered twice.
        if (found.uid) cursor = { ...cursor, uidNext: Math.max(cursor.uidNext, found.uid + 1) };
        note(`Code email "${found.subject}" from ${found.from}`);
        return found.code;
      },
    };
    // Mark the mailbox position and start the browser at the same time.
    const [, browser] = await Promise.allSettled([markMailbox(), launch(note)]);
    if (browser.status === 'rejected') throw browser.reason;
    ctx = browser.value;
    if (stopReason) throw new Error(stopReason);
    // Up to three attempts at a fully loaded dashboard. Emapta's API sometimes fails to load
    // ("Some data failed to load"); each new attempt starts a fresh browser and runs the pipeline
    // again (the saved session makes this quick). Nothing on My Shift is touched before this.
    // Warm-ups take one attempt: they must not run into the action they prepare for.
    const MAX_ATTEMPTS = Math.max(1, Math.min(3, maxAttempts));
    let page;
    let out;
    for (let attempt = 1; ; attempt++) {
      if (attempt > 1) {
        await ctx.close().catch(() => {});
        if (stopReason) throw new Error(stopReason);
        if (attempt === 3) {
          // Attempts 1 and 2 both failed: forget the saved session so Emapta authenticates
          // from scratch (fresh sign-in and 2FA code) on the last attempt.
          note(`Attempts 1 and 2 failed; resetting the session so Emapta authenticates again`);
          fs.rmSync(PROFILE_DIR, { recursive: true, force: true });
          run.sessionReset = true;
        }
        // A fresh mailbox position too (and a second chance if the mailbox was down before).
        await Promise.all([markMailbox(), relaunch()]);
      }
      if (process.env.SIMULATE_DASHBOARD_FAILURES && attempt <= Number(process.env.SIMULATE_DASHBOARD_FAILURES)) {
        await simulateDashboardFailure(ctx, note);
      }
      run.attempts = attempt;
      try {
        // A sign-in that has to start over does so in a fresh browser: Emapta's login page only
        // takes typing reliably in the first popup of a browser session.
        let reached = null;
        for (let restart = 1; !reached; restart++) {
          try {
            reached = await reachDashboard(ctx, io);
          } catch (err) {
            if (!err.restart || restart >= 3 || stopReason) throw err;
            note(`${err.message}; restarting the browser`);
            await relaunch();
          }
        }
        page = reached.page;
        run.sessionReused = reached.sessionReused;
        if (reached.sessionReused) for (const k of ['username', 'password', 'code']) step(k, 'skipped', 'Session reused');

        step('dashboard', 'active', attempt > 1 ? `Attempt ${attempt} of ${MAX_ATTEMPTS}` : undefined);
        out = await afterLogin({ page, settleMs: config.emapta.settleMs, note });
        if (attempt > 1) note(`Dashboard loaded on attempt ${attempt} of ${MAX_ATTEMPTS}`);
        break;
      } catch (err) {
        if (stopReason || !isRetryable(err)) throw err;
        const image = err.image || (await ctx.pages().filter((p) => !p.isClosed()).at(-1)?.screenshot().catch(() => null));
        await saveScreen(`attempt-${attempt}-screen.json`, ctx.pages().filter((p) => !p.isClosed()).at(-1));
        if (image) {
          fs.writeFileSync(path.join(dir, `attempt-${attempt}-failed.png`), image);
          run.errorShot = rel(`attempt-${attempt}-failed.png`);
          const failedStep = run.steps.find((s) => s.key === (err.step || 'dashboard'));
          if (failedStep) failedStep.shot = run.errorShot;
        }
        if (attempt >= MAX_ATTEMPTS) {
          if (MAX_ATTEMPTS === 1) throw err;
          throw Object.assign(new Error(`${err.message} (failed on all ${MAX_ATTEMPTS} attempts${run.sessionReset ? ', the last after a session reset' : ''})`), {
            step: err.step || 'dashboard',
            exhausted: true,
          });
        }
        note(`Attempt ${attempt} of ${MAX_ATTEMPTS} failed: ${err.message}; running the pipeline again`);
        // Reset the steps this attempt touched so the next one shows its own progress.
        for (const s of run.steps) if (['open', 'username', 'password', 'code', 'dashboard'].includes(s.key)) Object.assign(s, { status: 'pending', detail: null });
      }
    }
    fs.writeFileSync(path.join(dir, 'dashboard.png'), out.png);
    run.shot = rel('dashboard.png');
    run.errorShot = undefined;
    run.steps.find((s) => s.key === 'dashboard').shot = run.shot;
    step('dashboard', 'done', '');

    // Holidays are fetched only by a 'holidays' run: the manual button or the weekly Monday-noon job.
    if (action === 'holidays') {
      markFetchAttempt();
      await collectHolidays(page, note);
    }

    if (!ACTIONS[action]) {
      step('shift', 'skipped', action === 'holidays' ? 'Holidays updated' : 'Not checked');
    } else {
      step('shift', 'active', live ? 'Live' : 'Dry run');
      if (stopReason) throw Object.assign(new Error(stopReason), { step: 'shift' });
      try {
        const answer = action === 'clock-in' ? holidayAnswer(run) : { confirm: false, why: '' };
        const res = await runShiftAction(page, action, { live, note, aborted: stopped, confirmHoliday: answer.confirm, holidayWhy: answer.why });
        run.clicked = res.clicked;
        run.outcome = res.outcome;
        fs.writeFileSync(path.join(dir, 'shift.png'), res.image);
        run.steps.find((s) => s.key === 'shift').shot = rel('shift.png');
        run.shot = rel('shift.png');
        out.image = res.image;
        out.imageType = 'image/png';
        out.message = `${res.message} · ${out.message.replace(/^MyEmapta dashboard · /, '')}`;
        step('shift', 'done', res.outcome === 'rehearsed' ? 'Dry run · not pressed' : res.message);
      } catch (e) {
        if (e.clicked) run.clicked = true;
        throw Object.assign(e, { step: 'shift' });
      }
    }

    if (!notify) {
      run.steps.find((s) => s.key === 'notify').shot = run.shot;
      step('notify', 'skipped', 'Not sent');
      run.status = 'delivered';
      return run;
    }
    step('notify', 'active');
    const title = run.mode === 'live' ? `MyEmapta · ${ACTIONS[action].label}` : run.mode === 'rehearsal' ? `MyEmapta · ${ACTIONS[action].label} dry run` : 'MyEmapta';
    const sent = await sendPushover({ message: out.message, title, image: out.image, imageType: out.imageType, priority: run.mode === 'live' ? 1 : undefined });
    run.steps.find((s) => s.key === 'notify').shot = run.shot;
    step('notify', 'done', `Delivered · request ${sent.request.slice(0, 8)}`);
    run.status = 'delivered';
  } catch (err) {
    if (stopReason) {
      const why = /exceeded/.test(stopReason) ? `Run took longer than ${Math.round(budgetMs / 60000)} minutes and was stopped` : stopReason;
      err = Object.assign(new Error(why), { step: err.step, clicked: err.clicked });
    }
    if (err.clicked) run.clicked = true;
    run.status = 'failed';
    run.error = err.message;
    // Whether running the same thing again later could help, and is safe: never after a press
    // (or a possible press), never after Emapta rejected the username or password.
    run.retryable = !run.clicked && isRetryable(err);
    const blamed = err.step && run.steps.find((s) => s.key === err.step);
    const active = blamed || run.steps.find((s) => s.status === 'active') || run.steps.find((s) => s.status === 'pending');
    for (const s of run.steps) if (s.status === 'active' && s !== active) s.status = 'pending';
    if (active) step(active.key, 'failed', err.message);
    if (ctx) {
      // The newest page is the login popup when one is open; that is where a login fails.
      const p = ctx.pages().filter((x) => !x.isClosed()).at(-1);
      if (p && !run.errorShot) await shot('error', p);
      if (p && !stopReason) await saveScreen('error-screen.json', p);
    }
    if (notify && config.pushover.token && config.pushover.user && !run.steps.find((s) => s.key === 'notify' && s.status === 'failed')) {
      const what = run.mode === 'live' ? ACTIONS[action].label : run.mode === 'rehearsal' ? `${ACTIONS[action].label} dry run` : action === 'holidays' ? 'Holidays' : 'Screenshot';
      const clickNote = run.mode === 'live' ? (run.clicked ? ' Button may have been pressed; check MyEmapta.' : ' Not pressed.') : '';
      // A failure that will be tried again is not final: say when, at normal priority.
      let again = null;
      try {
        again = run.retryable && retryNote ? retryNote() : null;
      } catch {
        again = null;
      }
      const priority = action === 'holidays' || again ? 0 : config.pushover.alertPriority;
      // Failures that need you are sent at high priority (Pushover priority 1 by default; set
      // PUSHOVER_ALERT_PRIORITY=2 for emergency alerts that repeat until acknowledged).
      let image;
      try {
        if (run.errorShot) image = fs.readFileSync(path.join(SHOTS_DIR, run.errorShot.replace(/^\/shots\//, '')));
      } catch {
        /* send without image */
      }
      await sendPushover({
        title: `MyEmapta · ${what} failed${again ? ' (will retry)' : ''}`,
        message: `Run ${run.id}: ${err.message}${clickNote}${again ? ` ${again}` : ''}`,
        // A holiday fetch is not time-critical: normal priority, never an emergency.
        priority,
        image,
        imageType: 'image/png',
      })
        .then((r) => note(`Alert sent to Pushover (priority ${priority}) · request ${r.request.slice(0, 8)}`))
        .catch((e) => note(`Could not send the failure alert: ${e.message}`));
    }
  } finally {
    clearTimeout(watchdog);
    if (abortCurrent === stop) abortCurrent = null;
    run.endedAt = new Date().toISOString();
    for (const s of run.steps) if (s.status === 'pending') s.status = 'skipped';
    if (ctx) await ctx.close().catch(() => {});
  }
  return run;
}
