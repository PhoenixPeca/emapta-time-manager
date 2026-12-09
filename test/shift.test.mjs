// Offline safety tests for clock actions. No browser, no network: a fake page records clicks.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ACTIONS, parseShiftLabel, planShiftAction, runShiftAction, verifyByReload } from '../src/shift.js';

const CARD_IN = 'My Shift Holiday Bonifacio Day IN: 7:31 AM OUT: --';
const CARD_DONE = 'My Shift Regular IN: 6:45 AM OUT: 4:05 PM';
const CARD_EMPTY = 'My Shift Regular IN: -- OUT: --';
const OUT_BTN = { text: 'Clock-Out to end your shift', x: 997, y: 252, w: 403, h: 52 };
const IN_BTN = { text: 'Clock-In to start your shift', x: 997, y: 252, w: 403, h: 52 };

/** A fake dashboard page. `clicks` counts every attempt to click a card button. */
function fakePage(card, buttons) {
  const page = {
    clicks: 0,
    marked: 0,
    async evaluate(fn, arg) {
      const src = fn.toString();
      if (arg?.cmd === 'press') {
        page.clicks += 1;
        return { ok: true, text: buttons[0]?.text };
      }
      if (src.includes('__rehearsal_mark') && src.includes('createElement')) {
        page.marked += 1;
        return undefined;
      }
      if (arg?.cmd === 'shift') return { card, buttons };
      return null;
    },
    async screenshot() {
      return Buffer.from('png');
    },
  };
  return page;
}

const note = () => {};

test('parses the My Shift card', () => {
  assert.deepEqual(parseShiftLabel(CARD_IN), { clockIn: '7:31 AM', clockOut: null, found: true });
  assert.deepEqual(parseShiftLabel(CARD_DONE), { clockIn: '6:45 AM', clockOut: '4:05 PM', found: true });
  assert.deepEqual(parseShiftLabel(CARD_EMPTY), { clockIn: null, clockOut: null, found: true });
});

test('plans clock-out only when clocked in and not yet out', () => {
  const s = (card, buttons) => ({ card, buttons, ...parseShiftLabel(card) });
  assert.equal(planShiftAction('clock-out', s(CARD_IN, [OUT_BTN])).kind, 'press');
  assert.equal(planShiftAction('clock-out', s(CARD_DONE, [])).kind, 'already-done');
  assert.equal(planShiftAction('clock-out', s(CARD_EMPTY, [IN_BTN])).kind, 'blocked');
  assert.equal(planShiftAction('clock-out', s(CARD_IN, [IN_BTN])).kind, 'blocked');
  assert.equal(planShiftAction('clock-out', { card: null, buttons: [] }).kind, 'blocked');
});

test('plans clock-in only when not clocked in', () => {
  const s = (card, buttons) => ({ card, buttons, ...parseShiftLabel(card) });
  assert.equal(planShiftAction('clock-in', s(CARD_EMPTY, [IN_BTN])).kind, 'press');
  assert.equal(planShiftAction('clock-in', s(CARD_IN, [OUT_BTN])).kind, 'already-done');
  assert.equal(planShiftAction('clock-in', s(CARD_EMPTY, [OUT_BTN])).kind, 'blocked');
});

test('a rehearsal never clicks, even with the env lock open', async () => {
  process.env.ALLOW_CLOCK_ACTIONS = 'yes';
  const page = fakePage(CARD_IN, [OUT_BTN]);
  const res = await runShiftAction(page, 'clock-out', { live: false, note });
  assert.equal(res.outcome, 'rehearsed');
  assert.equal(res.clicked, false);
  assert.equal(page.clicks, 0);
  assert.equal(page.marked, 1);
  delete process.env.ALLOW_CLOCK_ACTIONS;
});

test('live mode refuses to click without ALLOW_CLOCK_ACTIONS=yes', async () => {
  delete process.env.ALLOW_CLOCK_ACTIONS;
  const page = fakePage(CARD_IN, [OUT_BTN]);
  await assert.rejects(runShiftAction(page, 'clock-out', { live: true, note }), /Refusing to click/);
  assert.equal(page.clicks, 0);
});

test('already clocked out: live mode does not click', async () => {
  process.env.ALLOW_CLOCK_ACTIONS = 'yes';
  const page = fakePage(CARD_DONE, []);
  const res = await runShiftAction(page, 'clock-out', { live: true, note });
  assert.equal(res.outcome, 'already-done');
  assert.equal(page.clicks, 0);
  delete process.env.ALLOW_CLOCK_ACTIONS;
});

test('wrong button for the action: blocked, no click', async () => {
  process.env.ALLOW_CLOCK_ACTIONS = 'yes';
  const page = fakePage(CARD_EMPTY, [IN_BTN]);
  await assert.rejects(runShiftAction(page, 'clock-out', { live: true, note }), /not possible/);
  assert.equal(page.clicks, 0);
  delete process.env.ALLOW_CLOCK_ACTIONS;
});

test('a live run is refused before it starts when the env lock is closed', async () => {
  // Hermetic: .env may hold ALLOW_CLOCK_ACTIONS=yes and real credentials. Values set here win over
  // .env (dotenv never overrides), so this can never start a real run, let alone press anything.
  process.env.ALLOW_CLOCK_ACTIONS = 'no';
  process.env.EMAPTA_USERNAME = '';
  process.env.EMAPTA_PASSWORD = '';
  process.env.IMAP_HOST = '';
  const { startRun } = await import('../src/runner.js');
  assert.throws(() => startRun('test', { action: 'clock-out', live: true, notify: false }), /locked/i);
});

test('which failures are retried', async () => {
  process.env.ALLOW_CLOCK_ACTIONS = 'no';
  process.env.EMAPTA_USERNAME = '';
  const { isRetryable } = await import('../src/runner.js');
  const e = (message, extra = {}) => Object.assign(new Error(message), extra);
  // Retried: flaky API, timeouts, missing code email, a code Emapta did not take.
  assert.equal(isRetryable(e('Emapta could not load the dashboard data ("Some data failed to load")', { retryable: true })), true);
  assert.equal(isRetryable(e('Login did not finish within 240s')), true);
  assert.equal(isRetryable(e('No code email arrived within 180s')), true);
  assert.equal(isRetryable(e('Emapta did not accept the 2FA code', { step: 'code' })), true);
  // Never retried: rejected username/password (could lock the account), config, safety refusals.
  assert.equal(isRetryable(e('Emapta says: Invalid username or email', { step: 'username' })), false);
  assert.equal(isRetryable(e('Emapta did not accept the password', { step: 'password' })), false);
  assert.equal(isRetryable(e('EMAPTA_USERNAME / EMAPTA_PASSWORD are not set')), false);
  assert.equal(isRetryable(e('Refusing to send: the page is identity.platform.emapta.com')), false);
});

test('live clock-out waits out Emapta\'s "Clocking Out..." progress dialog and confirms the time', async () => {
  process.env.ALLOW_CLOCK_ACTIONS = 'yes';
  // Replays 30 Nov: press, then a button-less progress dialog, then the card shows OUT.
  let reads = 0;
  const page = {
    clicks: 0,
    async evaluate(fn, arg) {
      const src = fn.toString();
      if (arg?.cmd === 'press') { page.clicks += 1; return { ok: true, text: OUT_BTN.text }; }
      if (arg?.cmd === 'dialog') return page.clicks && reads < 3 ? { text: 'Clocking Out...Please do not reload or exit this page', buttons: [] } : null;
      if (arg?.cmd === 'shift') {
        reads += 1;
        return page.clicks && reads >= 4 ? { card: CARD_DONE.replace('6:45 AM', '7:31 AM').replace('4:05 PM', '4:06 PM'), buttons: [] } : { card: CARD_IN, buttons: [OUT_BTN] };
      }
      return null;
    },
    async screenshot() { return Buffer.from('png'); },
  };
  const notes = [];
  const res = await runShiftAction(page, 'clock-out', { live: true, note: (m) => notes.push(m) });
  assert.equal(page.clicks, 1); // pressed once, never answered the progress dialog
  assert.equal(res.outcome, 'done');
  assert.match(res.message, /4:06 PM/);
  assert.ok(notes.some((n) => /Emapta is saving/.test(n)));
  delete process.env.ALLOW_CLOCK_ACTIONS;
});

test('live clock-out closes Emapta\'s "Done" result notice (read only as "Alert") and confirms the time', async () => {
  process.env.ALLOW_CLOCK_ACTIONS = 'yes';
  // Replays 3 Dec: press, then the "Clock-out Successful" dialog announced only as "Alert" with a
  // single Done button, hiding the card; once it is closed the card shows OUT 4:01 PM.
  const pressed = [];
  let open = false;
  const page = {
    async evaluate(fn, arg) {
      if (arg?.cmd === 'press') {
        pressed.push(arg.pattern);
        if (pressed.length === 1) open = true;
        else if (new RegExp(arg.pattern, 'i').test('Done')) open = false;
        return { ok: true, text: pressed.length === 1 ? OUT_BTN.text : 'Done' };
      }
      if (arg?.cmd === 'dialog') return open ? { text: 'Alert', buttons: ['Done'] } : null;
      if (arg?.cmd === 'shift') {
        if (!pressed.length) return { card: CARD_IN, buttons: [OUT_BTN] };
        return open ? { card: null, buttons: [] } : { card: 'My Shift Shift Completed IN: 6:44 AM OUT: 4:01 PM', buttons: [] };
      }
      return null;
    },
    async screenshot() { return Buffer.from('png'); },
  };
  const notes = [];
  const res = await runShiftAction(page, 'clock-out', { live: true, note: (m) => notes.push(m) });
  assert.equal(pressed.length, 2); // the card button once, then Done; nothing else
  assert.ok(new RegExp(pressed[1], 'i').test('Done') && !new RegExp(pressed[1], 'i').test(OUT_BTN.text));
  assert.equal(res.outcome, 'done');
  assert.match(res.message, /4:01 PM/);
  assert.ok(notes.some((n) => /closed the notice with "Done"/.test(n)));
  delete process.env.ALLOW_CLOCK_ACTIONS;
});

test('a "Done" notice that reports an error is not closed and stops the run', async () => {
  process.env.ALLOW_CLOCK_ACTIONS = 'yes';
  let clicks = 0;
  const page = {
    async evaluate(fn, arg) {
      if (arg?.cmd === 'press') { clicks += 1; return { ok: true, text: OUT_BTN.text }; }
      if (arg?.cmd === 'dialog') return clicks ? { text: 'Clock-out failed. Please try again', buttons: ['Done'] } : null;
      if (arg?.cmd === 'shift') return clicks ? { card: null, buttons: [] } : { card: CARD_IN, buttons: [OUT_BTN] };
      return null;
    },
    async screenshot() { return Buffer.from('png'); },
  };
  await assert.rejects(runShiftAction(page, 'clock-out', { live: true, note }), (e) => /failed/.test(e.message) && e.clicked === true);
  assert.equal(clicks, 1);
  delete process.env.ALLOW_CLOCK_ACTIONS;
});

test('live clock-out: card says "Unable to fetch data" after the press, a reload verifies it (4 Dec)', async () => {
  process.env.ALLOW_CLOCK_ACTIONS = 'yes';
  // Replays 4 Dec: press, saving "Alert", Done notice, then My Shift fails to load. Before, the
  // robot waited 45s and alerted; now it reloads and reads the card, pressing nothing more.
  const FAILED = 'My Shift Timebound: 7:00 AM - 4:00 PM Unable to fetch data. Please reload the page.';
  let presses = 0;
  let reloads = 0;
  let dialogReads = 0;
  const page = {
    async evaluate(fn, arg) {
      if (arg?.cmd === 'press') { presses += 1; return { ok: true, text: presses === 1 ? OUT_BTN.text : 'Done' }; }
      if (arg?.cmd === 'dialog') {
        if (presses === 1) return ++dialogReads < 2 ? { text: 'Alert', buttons: [] } : { text: 'Alert', buttons: ['Done'] };
        return null;
      }
      if (arg?.cmd === 'shift') {
        if (!presses) return { card: CARD_IN, buttons: [OUT_BTN] };
        if (!reloads) return { card: null, summary: FAILED, buttons: [] };
        return { card: 'My Shift Shift Completed IN: 6:45 AM OUT: 4:00 PM', buttons: [] };
      }
      if (arg?.cmd === 'text') return reloads ? 'My Shift Shift Completed' : FAILED;
      return null;
    },
    async reload() { reloads += 1; },
    async screenshot() { return Buffer.from('png'); },
  };
  const notes = [];
  const res = await runShiftAction(page, 'clock-out', { live: true, note: (m) => notes.push(m) });
  assert.equal(presses, 2); // Clock-Out once, then Done; never Clock-Out again
  assert.equal(reloads, 1);
  assert.equal(res.outcome, 'done');
  assert.match(res.message, /4:00 PM \(verified after reload 1\)/);
  assert.ok(notes.some((n) => /Unable to fetch data" after the press; reloading/.test(n)));
  delete process.env.ALLOW_CLOCK_ACTIONS;
});

test('verify by reload: tries 3 times, never presses, and says so when the press did not register', async () => {
  const make = (shift) => {
    const page = {
      presses: 0,
      reloads: 0,
      async evaluate(fn, arg) {
        if (arg?.cmd === 'press') { page.presses += 1; return { ok: true }; }
        if (arg?.cmd === 'shift') return shift(page);
        if (arg?.cmd === 'text') return '';
        return null;
      },
      async reload() { page.reloads += 1; },
      async screenshot() { return Buffer.from('png'); },
    };
    return page;
  };
  const opts = { loadWaitMs: 1500, pauseMs: 0 };
  // Card never loads: three reloads, then null (the caller alerts).
  const never = make(() => ({ card: null, summary: 'My Shift Unable to fetch data. Please reload the page.', buttons: [] }));
  assert.equal(await verifyByReload(never, 'clock-out', ACTIONS['clock-out'], note, opts), null);
  assert.equal(never.reloads, 3);
  assert.equal(never.presses, 0);
  // Loads on the 2nd reload with the time: done.
  const second = make((p) => (p.reloads < 2 ? { card: null, buttons: [] } : { card: CARD_DONE, buttons: [] }));
  const ok = await verifyByReload(second, 'clock-out', ACTIONS['clock-out'], note, opts);
  assert.equal(ok.outcome, 'done');
  assert.match(ok.message, /4:05 PM \(verified after reload 2\)/);
  // Loads but still offers Clock-Out after every reload: a clear "did not register", not pressed.
  const notDone = make(() => ({ card: CARD_IN, buttons: [OUT_BTN] }));
  await assert.rejects(verifyByReload(notDone, 'clock-out', ACTIONS['clock-out'], note, opts), (e) => /may not have registered/.test(e.message) && e.clicked === true);
  assert.equal(notDone.reloads, 3);
  assert.equal(notDone.presses, 0);
});

test('reminder notification: emergency priority with a calendar link', async () => {
  process.env.ALLOW_CLOCK_ACTIONS = 'no';
  process.env.EMAPTA_USERNAME = '';
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { DATA_DIR } = await import('../src/config.js');
  const { reminderTick } = await import('../src/scheduler.js');
  const files = ['clock-plan.json', 'reminders-sent.json'].map((f) => path.join(DATA_DIR, f));
  const backup = files.map((f) => (fs.existsSync(f) ? fs.readFileSync(f) : null));
  try {
    for (const f of files) fs.rmSync(f, { force: true });
    const sent = [];
    const fake = async (msg) => { sent.push(msg); return { request: 'test' }; };
    const fri8pm = new Date('2026-12-04T20:00:00+08:00');
    await reminderTick(fri8pm, fake);
    await reminderTick(new Date('2026-12-04T20:01:00+08:00'), fake); // same slot: not again
    assert.equal(sent.length, 1);
    assert.equal(sent[0].priority, 2);
    assert.match(sent[0].title, /Update next week's schedule/);
    assert.match(sent[0].message, /Mon 7 Dec – Sun 13 Dec/);
    assert.match(sent[0].url, /#calendar$/);
    await reminderTick(new Date('2026-12-05T08:00:00+08:00'), fake);
    assert.match(sent[1].title, /2nd reminder/);
  } finally {
    files.forEach((f, i) => (backup[i] == null ? fs.rmSync(f, { force: true }) : fs.writeFileSync(f, backup[i])));
  }
});

test('after a press, any failure counts as "may have been pressed" so nothing retries it', async () => {
  process.env.ALLOW_CLOCK_ACTIONS = 'yes';
  let pressed = false;
  const page = {
    async evaluate(fn, arg) {
      const src = fn.toString();
      if (arg?.cmd === 'press') { pressed = true; return { ok: true, text: OUT_BTN.text }; }
      if (pressed) throw new Error('Target page, context or browser has been closed');
      if (arg?.cmd === 'shift') return { card: CARD_IN, buttons: [OUT_BTN] };
      return null;
    },
    async screenshot() { return Buffer.from('png'); },
  };
  await assert.rejects(runShiftAction(page, 'clock-out', { live: true, note }), (e) => e.clicked === true);
  delete process.env.ALLOW_CLOCK_ACTIONS;
});

test('a guard refusal before the press is not counted as pressed', async () => {
  process.env.ALLOW_CLOCK_ACTIONS = 'yes';
  const page = {
    async evaluate(fn, arg) {
      const src = fn.toString();
      if (arg?.cmd === 'press') return { ok: false, count: 2 };
      if (arg?.cmd === 'shift') return { card: CARD_IN, buttons: [OUT_BTN] };
      return null;
    },
    async screenshot() { return Buffer.from('png'); },
  };
  await assert.rejects(runShiftAction(page, 'clock-out', { live: true, note }), (e) => /found 2/.test(e.message) && !e.clicked);
  // A stopped run never presses.
  await assert.rejects(runShiftAction(page, 'clock-out', { live: true, note, aborted: () => true }), (e) => /stopped before pressing/.test(e.message) && !e.clicked);
  delete process.env.ALLOW_CLOCK_ACTIONS;
});

test('a run lock left by an earlier process with the same PID does not block runs', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { DATA_DIR } = await import('../src/config.js');
  const { isRunning } = await import('../src/runner.js');
  const lock = path.join(DATA_DIR, 'run.lock');
  const backup = fs.existsSync(lock) ? fs.readFileSync(lock) : null;
  try {
    // After a container restart the new server often gets the old PID back.
    fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, token: 'previous-process', runId: 1, at: Date.now() }));
    assert.equal(isRunning(), false);
  } finally {
    backup == null ? fs.rmSync(lock, { force: true }) : fs.writeFileSync(lock, backup);
  }
});

test('after a restart, a cut-off clock action is retried only if it never reached the button', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { DATA_DIR } = await import('../src/config.js');
  const { reconcileInterrupted } = await import('../src/scheduler.js');
  const { loadPlan, savePlan } = await import('../src/clockplan.js');
  const file = path.join(DATA_DIR, 'clock-plan.json');
  const backup = fs.existsSync(file) ? fs.readFileSync(file) : null;
  try {
    const now = new Date('2026-12-01T06:50:00+08:00');
    const plan = loadPlan();
    plan.days = {
      '2026-12-01': {
        in: true,
        out: true,
        results: {
          // Live, and no run record: it may have pressed. Never repeated.
          in: { status: 'running', mode: 'live', attempt: 1, runId: null },
          // A rehearsal clicks nothing; but 16:05 is far away, so the retry time is set now.
          out: { status: 'running', mode: 'rehearsal', attempt: 1, runId: null },
        },
      },
    };
    savePlan(plan);
    const alerts = reconcileInterrupted(now);
    assert.equal(alerts.length, 2);
    const after = loadPlan().days['2026-12-01'].results;
    assert.equal(after.in.status, 'failed');
    assert.equal(after.in.clicked, null);
    assert.equal(after.in.retryAt, null);
    assert.match(alerts[0].message, /will not be repeated/);
    assert.equal(after.out.clicked, false);
    assert.equal(after.out.retryable, true);
  } finally {
    backup == null ? fs.rmSync(file, { force: true }) : fs.writeFileSync(file, backup);
  }
});

// ---- Inside the clock windows: no IN/OUT row, one large button (dashboard of 3 Dec, 6:24 AM) --
const WINDOW_IN = { card: null, summary: "My Shift Timebound: 7:00 AM - 4:00 PM It's time to start your shift", buttons: [IN_BTN] };
const WINDOW_OUT = { card: null, summary: "My Shift Timebound: 7:00 AM - 4:00 PM It's time to end your shift", buttons: [OUT_BTN] };
const windowShift = (w) => ({ ...w, completed: false, ...parseShiftLabel('') });

test('clock windows: the offered button decides when the card shows no times', () => {
  assert.equal(planShiftAction('clock-in', windowShift(WINDOW_IN)).kind, 'press');
  assert.equal(planShiftAction('clock-out', windowShift(WINDOW_OUT)).kind, 'press');
  // Card offers the other action: clock-in is already done; clock-out is not possible yet.
  assert.equal(planShiftAction('clock-in', windowShift(WINDOW_OUT)).kind, 'already-done');
  assert.equal(planShiftAction('clock-out', windowShift(WINDOW_IN)).kind, 'blocked');
  // Shift completed: nothing to do either way.
  const done = { card: null, summary: 'My Shift Shift Completed', buttons: [], completed: true, ...parseShiftLabel('') };
  assert.equal(planShiftAction('clock-out', done).kind, 'already-done');
  assert.equal(planShiftAction('clock-in', done).kind, 'already-done');
  // Nothing readable at all: still refused.
  assert.equal(planShiftAction('clock-in', { card: null, summary: null, buttons: [], ...parseShiftLabel('') }).kind, 'blocked');
});

test('clock-in window dry run marks the button and presses nothing', async () => {
  process.env.ALLOW_CLOCK_ACTIONS = 'yes';
  const page = fakePage(null, [IN_BTN]);
  const notes = [];
  const res = await runShiftAction(page, 'clock-in', { live: false, note: (m) => notes.push(m) });
  assert.equal(res.outcome, 'rehearsed');
  assert.equal(page.clicks, 0);
  assert.equal(page.marked, 1);
  delete process.env.ALLOW_CLOCK_ACTIONS;
});

test('live clock-in in the window: confirmed when the card flips to Clock-Out, not when a dialog hides it', async () => {
  process.env.ALLOW_CLOCK_ACTIONS = 'yes';
  let reads = 0;
  const page = {
    clicks: 0,
    async evaluate(fn, arg) {
      if (arg?.cmd === 'press') { page.clicks += 1; return { ok: true, text: IN_BTN.text }; }
      // After the press: a progress dialog hides the card (no buttons), then the card offers Clock-Out.
      if (arg?.cmd === 'dialog') return page.clicks && reads <= 3 ? { text: 'Clocking In... Please do not reload or exit this page', buttons: [] } : null;
      if (arg?.cmd === 'shift') {
        if (!page.clicks) return { card: null, summary: WINDOW_IN.summary, buttons: [IN_BTN] };
        reads += 1;
        return reads <= 3 ? { card: null, summary: null, buttons: [] } : { card: null, summary: 'My Shift', buttons: [OUT_BTN] };
      }
      return null;
    },
    async screenshot() { return Buffer.from('png'); },
  };
  const res = await runShiftAction(page, 'clock-in', { live: true, note });
  assert.equal(page.clicks, 1);
  assert.equal(res.outcome, 'done');
  assert.match(res.message, /offers "Clock-Out/);
  assert.ok(reads > 3, 'did not call it done while the dialog hid the card');
  delete process.env.ALLOW_CLOCK_ACTIONS;
});

test('live clock-in waits out a buttonless dialog announced only as "Alert" (3 Dec 6:44 AM)', async () => {
  process.env.ALLOW_CLOCK_ACTIONS = 'yes';
  let polls = 0;
  const page = {
    clicks: 0,
    async evaluate(fn, arg) {
      if (arg?.cmd === 'press') { page.clicks += 1; return { ok: true, text: IN_BTN.text }; }
      if (arg?.cmd === 'dialog') return page.clicks && polls <= 4 ? { text: 'Alert', buttons: [] } : null;
      if (arg?.cmd === 'shift') {
        if (!page.clicks) return { card: null, summary: WINDOW_IN.summary, buttons: [IN_BTN] };
        polls += 1;
        // Behind the dialog the card says "Loading details. Please wait...", then shows the time.
        return polls <= 4 ? { card: null, summary: 'My Shift Loading details. Please wait...', buttons: [] } : { card: 'My Shift Regular IN: 6:44 AM OUT: --', buttons: [OUT_BTN] };
      }
      return null;
    },
    async screenshot() { return Buffer.from('png'); },
  };
  const notes = [];
  const res = await runShiftAction(page, 'clock-in', { live: true, note: (m) => notes.push(m) });
  assert.equal(page.clicks, 1); // never pressed or answered anything else
  assert.equal(res.outcome, 'done');
  assert.match(res.message, /Clocked in at 6:44 AM/);
  assert.ok(notes.some((n) => /nothing to answer/.test(n)));
  delete process.env.ALLOW_CLOCK_ACTIONS;
});

test('a buttonless dialog that reports an error stops the run as "may have been pressed"', async () => {
  process.env.ALLOW_CLOCK_ACTIONS = 'yes';
  const page = {
    clicks: 0,
    async evaluate(fn, arg) {
      if (arg?.cmd === 'press') { page.clicks += 1; return { ok: true, text: IN_BTN.text }; }
      if (arg?.cmd === 'dialog') return page.clicks ? { text: 'Alert Something went wrong. Please try again', buttons: [] } : null;
      if (arg?.cmd === 'shift') return page.clicks ? { card: null, summary: null, buttons: [] } : { card: null, summary: WINDOW_IN.summary, buttons: [IN_BTN] };
      return null;
    },
    async screenshot() { return Buffer.from('png'); },
  };
  await assert.rejects(runShiftAction(page, 'clock-in', { live: true, note }), (e) => e.clicked === true && /Something went wrong/.test(e.message));
  assert.equal(page.clicks, 1);
  delete process.env.ALLOW_CLOCK_ACTIONS;
});

test('live clock-out in the window waits out the "Alert" saving dialog and confirms the OUT time', async () => {
  process.env.ALLOW_CLOCK_ACTIONS = 'yes';
  let polls = 0;
  const page = {
    clicks: 0,
    async evaluate(fn, arg) {
      if (arg?.cmd === 'press') { page.clicks += 1; return { ok: true, text: OUT_BTN.text }; }
      if (arg?.cmd === 'dialog') return page.clicks && polls <= 4 ? { text: 'Alert', buttons: [] } : null;
      if (arg?.cmd === 'shift') {
        if (!page.clicks) return { card: null, summary: WINDOW_OUT.summary, buttons: [OUT_BTN] };
        polls += 1;
        // Behind the dialog the card is loading; then it shows the completed shift (as seen on 2 Dec).
        return polls <= 4
          ? { card: null, summary: 'My Shift Loading details. Please wait...', buttons: [] }
          : { card: 'My Shift Timebound: 7:00 AM - 4:00 PM Shift Completed IN: 6:45 AM OUT: 4:01 PM', buttons: [] };
      }
      return null;
    },
    async screenshot() { return Buffer.from('png'); },
  };
  const notes = [];
  const res = await runShiftAction(page, 'clock-out', { live: true, note: (m) => notes.push(m) });
  assert.equal(page.clicks, 1);
  assert.equal(res.outcome, 'done');
  assert.match(res.message, /Clocked out at 4:01 PM/);
  assert.ok(notes.some((n) => /nothing to answer/.test(n)));
  delete process.env.ALLOW_CLOCK_ACTIONS;
});

test('clock-out confirmed by "Shift Completed" alone when the card shows no times', async () => {
  process.env.ALLOW_CLOCK_ACTIONS = 'yes';
  let polls = 0;
  const page = {
    clicks: 0,
    async evaluate(fn, arg) {
      if (arg?.cmd === 'press') { page.clicks += 1; return { ok: true, text: OUT_BTN.text }; }
      if (arg?.cmd === 'dialog') return page.clicks && polls <= 2 ? { text: 'Alert', buttons: [] } : null;
      if (arg?.cmd === 'shift') {
        if (!page.clicks) return { card: null, summary: WINDOW_OUT.summary, buttons: [OUT_BTN] };
        polls += 1;
        // While the dialog is up the Clock-Out button is hidden: that alone must not count.
        return polls <= 2 ? { card: null, summary: 'My Shift', buttons: [] } : { card: null, summary: 'My Shift Shift Completed', buttons: [] };
      }
      return null;
    },
    async screenshot() { return Buffer.from('png'); },
  };
  const res = await runShiftAction(page, 'clock-out', { live: true, note });
  assert.equal(page.clicks, 1);
  assert.equal(res.outcome, 'done');
  assert.match(res.message, /shift completed/);
  assert.ok(polls > 2, 'not called done while the dialog was up');
  delete process.env.ALLOW_CLOCK_ACTIONS;
});

// 8 Dec 6:45 AM: a Philippine holiday. My Shift reads "Holiday Feast of the Immaculate Conception
// of Mary"; pressing Clock-in brings up "Start a shift on a Holiday?" (Cancel | Clock In), which
// Flutter announces only as "Alert".
const HOLIDAY_CARD = 'My Shift Holiday Feast of the Immaculate Conception of Mary Philippines';
const HOLIDAY_IN_BTN = { text: 'Clock-in', x: 1281, y: 184, w: 119, h: 52 };

/** The 8 Dec page. `holidayCard: false` plays the same dialog on an ordinary day. */
function holidayPage({ holidayCard = true } = {}) {
  const summary = holidayCard ? HOLIDAY_CARD : 'My Shift Regular';
  const page = {
    pressed: [],
    asking: false,
    async evaluate(fn, arg) {
      if (arg?.cmd === 'press') {
        page.pressed.push(arg.pattern);
        const re = new RegExp(arg.pattern, 'i');
        if (page.pressed.length === 1) {
          page.asking = true;
          return { ok: true, text: HOLIDAY_IN_BTN.text };
        }
        // Only the dialog's own "Clock In" answers it; the card's "Clock-in" must not match.
        if (re.test(HOLIDAY_IN_BTN.text)) throw new Error('pressed the card button twice');
        if (re.test('Clock In')) page.asking = false;
        return { ok: true, text: 'Clock In' };
      }
      if (arg?.cmd === 'dialog') return page.asking ? { text: 'Alert', buttons: ['Cancel', 'Clock In'] } : null;
      if (arg?.cmd === 'shift') {
        if (page.pressed.length < 2) return { card: null, summary, buttons: [HOLIDAY_IN_BTN] };
        return { card: `${summary} IN: 6:46 AM OUT: --`, buttons: [] };
      }
      return null;
    },
    async screenshot() { return Buffer.from('png'); },
  };
  return page;
}

test('holiday clock-in chosen by hand: answers "Start a shift on a Holiday?" with Clock In (8 Dec)', async () => {
  process.env.ALLOW_CLOCK_ACTIONS = 'yes';
  const page = holidayPage();
  const notes = [];
  const res = await runShiftAction(page, 'clock-in', { live: true, note: (m) => notes.push(m), confirmHoliday: true });
  assert.equal(page.pressed.length, 2); // the card's Clock-in once, then the dialog's Clock In
  assert.ok(new RegExp(page.pressed[1], 'i').test('Clock In'));
  assert.ok(!new RegExp(page.pressed[1], 'i').test('Cancel'));
  assert.equal(res.outcome, 'done');
  assert.match(res.message, /Clocked in at 6:46 AM · holiday prompt confirmed/);
  assert.ok(notes.some((n) => /confirmed the holiday prompt with "Clock In"/.test(n)));
  delete process.env.ALLOW_CLOCK_ACTIONS;
});

test('holiday clock-in on a day nobody switched on by hand: the question is left unanswered', async () => {
  process.env.ALLOW_CLOCK_ACTIONS = 'yes';
  const page = holidayPage();
  await assert.rejects(
    runShiftAction(page, 'clock-in', { live: true, note }), // confirmHoliday defaults to false
    (e) => /holiday/.test(e.message) && /did not clock in/.test(e.message) && e.clicked === true,
  );
  assert.equal(page.pressed.length, 1);
  delete process.env.ALLOW_CLOCK_ACTIONS;
});

test('the same "Alert" with Cancel | Clock In on an ordinary day is not answered', async () => {
  process.env.ALLOW_CLOCK_ACTIONS = 'yes';
  const page = holidayPage({ holidayCard: false });
  await assert.rejects(
    runShiftAction(page, 'clock-in', { live: true, note, confirmHoliday: true }),
    (e) => /does not recognise/.test(e.message) && /Cancel \| Clock In/.test(e.message) && e.clicked === true,
  );
  assert.equal(page.pressed.length, 1);
  delete process.env.ALLOW_CLOCK_ACTIONS;
});

test('holiday dry run says whether the holiday prompt would be confirmed, and presses nothing', async () => {
  const page = holidayPage();
  page.evaluate = ((inner) => async (fn, arg) => (fn.toString().includes('__rehearsal_mark') ? undefined : inner(fn, arg)))(page.evaluate);
  const yes = await runShiftAction(page, 'clock-in', { live: false, note, confirmHoliday: true });
  const no = await runShiftAction(page, 'clock-in', { live: false, note });
  assert.equal(page.pressed.length, 0);
  assert.match(yes.message, /would confirm Emapta's holiday prompt/);
  assert.match(no.message, /would not confirm Emapta's holiday prompt/);
});

test('the holiday prompt is confirmed only when a person chose to work the holiday', async () => {
  const { holidayAnswer } = await import('../src/runner.js');
  const list = () => ({ fetchedAt: '2026-12-01T00:00:00Z', years: ['2026'], holidays: [
    { date: '2026-12-08', country: 'PH', name: 'Immaculate Conception' },
    { date: '2026-12-25', country: 'PH', name: 'Christmas Day' },
    { date: '2026-12-25', country: 'AU', name: 'Christmas Day' },
  ] });
  const at = (date, day, extra = {}) => [{ calendar: { date, which: 'in', attempt: 1 } }, { plan: () => ({ autoWeekdays: true, autoHolidays: [], days: { [date]: day }, ...extra }), holidays: list }];
  const ask = (...a) => holidayAnswer(...a).confirm;
  assert.equal(ask({ calendar: null }), true); // panel or command line
  assert.equal(ask(...at('2026-12-08', { in: true, manual: true })), true); // switched on by hand
  assert.equal(ask(...at('2026-12-08', { in: true, auto: true })), false); // auto-schedule, PH not ticked
  assert.equal(ask(...at('2026-12-08', { in: true })), false); // Weekdays preset
  // PH holidays ticked: auto-schedule (or Weekdays) put the day on, and the robot may answer.
  const ph = holidayAnswer(...at('2026-12-08', { in: true, auto: true }, { autoHolidays: ['PH'] }));
  assert.deepEqual(ph, { confirm: true, why: 'auto-schedule is set to work PH holidays' });
  // Auto-schedule switched off afterwards: the days it filled stay on, and so does the answer.
  assert.equal(ask(...at('2026-12-08', { in: true, auto: true }, { autoHolidays: ['PH'], autoWeekdays: false })), true);
  assert.equal(ask(...at('2026-12-25', { in: true, auto: true }, { autoHolidays: ['PH'] })), false); // also an AU holiday
  assert.equal(ask(...at('2026-12-25', { in: true, auto: true }, { autoHolidays: ['PH', 'AU'] })), true);
  assert.equal(ask(...at('2026-12-09', { in: true, auto: true }, { autoHolidays: ['PH'] })), false); // not a holiday on the list
  assert.equal(ask({ calendar: { date: '2026-12-08' } }, { plan: () => { throw new Error('unreadable'); } }), false);
});

test('a holiday left unanswered says why in the alert', async () => {
  process.env.ALLOW_CLOCK_ACTIONS = 'yes';
  const page = holidayPage();
  await assert.rejects(
    runShiftAction(page, 'clock-in', { live: true, note, holidayWhy: 'this day was not switched on by hand, and auto-schedule is not set to work this holiday' }),
    (e) => /did not clock in: this day was not switched on by hand, and auto-schedule is not set to work this holiday\./.test(e.message),
  );
  delete process.env.ALLOW_CLOCK_ACTIONS;
});
