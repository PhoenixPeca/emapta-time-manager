// Clock-in / clock-out on the MyEmapta dashboard's "My Shift" card.
//
// SAFETY: this is a production attendance system. Every run is a REHEARSAL unless BOTH locks
// are open: the caller asks for live mode (`live: true`) AND the environment has
// ALLOW_CLOCK_ACTIONS=yes. A rehearsal reads the card, finds the button and checks it is the
// right action for the current state, marks it in the screenshot, and clicks nothing.
// The only code that clicks anything on the card is `pressGuarded`, which checks both locks
// itself immediately before every click.

// What the card and its buttons are called comes from the site profile (site.js); the page is
// read by role and accessible name (page-agent.js), never by classes, ids or colours.
import { agent } from './page-agent.js';
import { anyOf, rx, site } from './site.js';

/** A pattern matching exactly this button name. */
const exact = (name) => new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const ACTIONS = {
  'clock-in': { label: 'Clock-in', button: anyOf(site.text.clockInButton), verb: 'clock in' },
  'clock-out': { label: 'Clock-out', button: anyOf(site.text.clockOutButton), verb: 'clock out' },
};

export function liveAllowed() {
  return process.env.ALLOW_CLOCK_ACTIONS === 'yes';
}

const TIME = /\b\d{1,2}:\d{2}\s*[AP]M\b/i;

/** Parse the card's text: "My Shift Holiday Bonifacio Day IN: 7:31 AM OUT: --" */
export function parseShiftLabel(label) {
  const inMatch = label.match(rx.shiftIn);
  const outMatch = label.match(rx.shiftOut);
  // The time is the first group any pattern captured (patterns may each have their own group).
  const time = (m) => m && m.slice(1).find((g) => g != null);
  const value = (m) => (time(m) && TIME.test(time(m)) ? time(m).match(TIME)[0].replace(/\s+/g, ' ').toUpperCase() : null);
  return {
    clockIn: value(inMatch),
    clockOut: value(outMatch),
    found: Boolean(inMatch || outMatch),
  };
}

/**
 * Read the My Shift card and its buttons. Reads only; clicks nothing but the page's
 * accessibility switch. The card is the smallest block showing both an IN and an OUT time
 * (preferring one titled "My Shift"), so a renamed title or a restyled card still reads.
 */
export async function readShift(page) {
  const raw = await agent(page, 'shift');
  // Button boxes as left/top for the rehearsal mark.
  const buttons = (raw.buttons || []).map((b) => ({ ...b, x: b.left ?? b.x, y: b.top ?? b.y }));
  const summary = raw.summary || raw.card || null;
  return { card: raw.card, summary, completed: rx.shiftCompleted.test(summary || ''), buttons, ...parseShiftLabel(raw.card || '') };
}

const describe = (shift) =>
  shift.found ? `IN ${shift.clockIn || '--'} · OUT ${shift.clockOut || '--'}` : shift.summary ? `"${shift.summary.slice(0, 120)}" (no times shown)` : 'card not read';

/**
 * Decide what an action would do given the card's state. Never clicks.
 * @returns {{ kind: 'press'|'already-done'|'blocked', reason: string, button?: object }}
 */
export function planShiftAction(action, shift) {
  const spec = ACTIONS[action];
  if (!spec) return { kind: 'blocked', reason: `Unknown action "${action}"` };
  const buttons = shift.buttons || [];
  if (!shift.card && !shift.summary && !buttons.length) return { kind: 'blocked', reason: 'The My Shift card was not found on the dashboard' };
  const button = buttons.find((b) => spec.button.test(b.text));
  const other = buttons.find((b) => !spec.button.test(b.text));
  // Two sources of truth. When the card shows its IN/OUT row, the times decide. Inside the clock
  // windows Emapta hides that row and shows one large button instead; then the button it offers
  // is the state: Clock-In only before clocking in, Clock-Out only after.
  const timesShown = Boolean(shift.found);

  if (action === 'clock-out') {
    if (shift.clockOut) return { kind: 'already-done', reason: `Already clocked out at ${shift.clockOut}` };
    if (shift.completed) return { kind: 'already-done', reason: 'Shift already completed' };
    if (timesShown && !shift.clockIn) return { kind: 'blocked', reason: 'Not clocked in yet, so there is nothing to clock out of' };
    if (!timesShown && !button && other) return { kind: 'blocked', reason: `Not clocked in yet: the card offers "${other.text}"` };
  } else {
    if (shift.clockIn) return { kind: 'already-done', reason: `Already clocked in at ${shift.clockIn}` };
    if (shift.completed) return { kind: 'already-done', reason: 'Shift already completed' };
    if (!timesShown && !button && other) return { kind: 'already-done', reason: `Already clocked in: the card offers "${other.text}"` };
  }
  if (!button) {
    return {
      kind: 'blocked',
      reason: other ? `The card shows "${other.text}", not a ${spec.label} button` : `No ${spec.label} button on the card`,
    };
  }
  return { kind: 'press', reason: `Ready to press "${button.text}"`, button };
}

/**
 * The only function that clicks on the shift card. It re-checks both locks itself and clicks the
 * accessibility node whose label matches, never a bare screen position.
 */
async function pressGuarded(page, labelPattern, { live }) {
  if (live !== true || !liveAllowed()) {
    throw Object.assign(new Error('Refusing to click: live clock actions need live mode and ALLOW_CLOCK_ACTIONS=yes'), { notClicked: true });
  }
  // The page agent clicks only if exactly one visible button has a matching name.
  const clicked = await agent(page, 'press', { pattern: labelPattern.source });
  if (!clicked.ok) throw Object.assign(new Error(`Expected exactly one matching button, found ${clicked.count}; nothing was clicked`), { notClicked: true });
  return clicked.text;
}

/** Mark the button the action would press, for the rehearsal screenshot (visual only, local). */
async function markButton(page, button, text) {
  await page.evaluate(
    ({ b, text }) => {
      const box = document.createElement('div');
      box.id = '__rehearsal_mark';
      Object.assign(box.style, {
        position: 'fixed', left: `${b.x - 8}px`, top: `${b.y - 8}px`, width: `${b.w + 16}px`, height: `${b.h + 16}px`,
        border: '3px solid #d3301f', borderRadius: '14px', zIndex: 2147483647, pointerEvents: 'none',
        boxShadow: '0 0 0 9999px rgba(18,18,18,.35)',
      });
      const tag = document.createElement('div');
      tag.textContent = text;
      Object.assign(tag.style, {
        position: 'absolute', left: '0', top: '100%', marginTop: '8px', padding: '4px 8px', background: '#d3301f', color: '#fff',
        font: '700 13px Arial Narrow, Arial, sans-serif', letterSpacing: '.08em', textTransform: 'uppercase', borderRadius: '4px', whiteSpace: 'nowrap',
      });
      box.appendChild(tag);
      document.body.appendChild(box);
    },
    { b: button, text },
  );
}
const unmark = (page) => page.evaluate(() => document.getElementById('__rehearsal_mark')?.remove()).catch(() => {});

/**
 * Run a clock action on the dashboard page.
 * @param {import('playwright').Page} page   the logged-in HCM dashboard
 * @param {'clock-in'|'clock-out'} action
 * @param {{ live: boolean, note: (m:string)=>void, aborted?: ()=>boolean }} opts
 * @returns {Promise<{ outcome: 'rehearsed'|'done'|'already-done', message: string, image: Buffer, clicked: boolean, shift: object }>}
 */
export async function runShiftAction(page, action, opts) {
  const { live, note } = opts;
  const spec = ACTIONS[action];
  let shift = await readShift(page);
  for (let i = 0; i < 20 && !shift.card && !shift.buttons.length; i++) {
    await sleep(500);
    shift = await readShift(page);
  }
  note(`My Shift: ${describe(shift)} · button "${shift.buttons.map((b) => b.text).join('", "') || 'none'}"`);
  const plan = planShiftAction(action, shift);

  if (plan.kind === 'blocked') throw new Error(`${spec.label} not possible: ${plan.reason}`);
  if (plan.kind === 'already-done') {
    note(plan.reason);
    return { outcome: 'already-done', message: plan.reason, image: await page.screenshot({ type: 'png' }), clicked: false, shift };
  }

  // On a holiday Emapta asks "Start a shift on a Holiday?" after Clock-in, warning that it may need
  // review and cancels approved leave. The robot answers Clock In only when a person chose to work
  // it (`confirmHoliday`, decided by the runner, which says why in `holidayWhy`); otherwise it
  // leaves the question unanswered.
  const holiday = action === 'clock-in' && rx.holiday.test(shift.summary || '') ? shift.summary.replace(rx.shiftCard, '').trim() : null;
  const confirmHoliday = opts.confirmHoliday === true;
  const holidayWhy = opts.holidayWhy || (confirmHoliday ? 'this clock-in was chosen by hand' : 'this day was not switched on by hand');
  if (holiday) note(`My Shift marks today as a holiday ("${holiday.slice(0, 100)}"): Emapta will ask to confirm, and the robot will ${confirmHoliday ? 'confirm' : 'not confirm'}, since ${holidayWhy}`);

  if (!live) {
    await markButton(page, plan.button, 'Dry run · not pressed');
    const image = await page.screenshot({ type: 'png' });
    await unmark(page);
    const holidayNote = holiday ? ` · holiday: the robot would ${confirmHoliday ? 'confirm' : 'not confirm'} Emapta's holiday prompt` : '';
    const message = `Dry run: found "${plan.button.text}", not pressed · ${describe(shift)}${holidayNote}`;
    note(message);
    return { outcome: 'rehearsed', message, image, clicked: false, shift };
  }

  // LIVE. One press of the card's button, then confirm only a dialog that is clearly about this action.
  // From the moment a press is attempted, any failure counts as "may have been pressed" (clicked:
  // true), unless the guard proved nothing was clicked. Nothing upstream ever retries such a run.
  if (opts.aborted?.()) throw Object.assign(new Error('Run was stopped before pressing'), { notClicked: true });
  try {
    const seen = {};
    const res = await pressAndConfirm(page, action, spec, { live, note, holiday, confirmHoliday, holidayWhy, seen });
    if (seen.holiday) res.message = `${res.message} · holiday prompt confirmed`;
    return res;
  } catch (e) {
    if (e.notClicked && !e.afterPress) throw e;
    throw Object.assign(e, { clicked: true });
  }
}

async function pressAndConfirm(page, action, spec, { live, note, holiday = null, confirmHoliday = false, holidayWhy = '', seen = {} }) {
  const pressed = await pressGuarded(page, spec.button, { live });
  note(`LIVE: pressed "${pressed}"`);
  let confirmedDialog = false;
  let sawProgress = false;
  let sawWaiting = '';
  let dismissed = 0;
  let loadFailedSince = 0;
  let sawSuccess = '';
  // 45 s for proof; while Emapta shows a dialog with nothing to answer (its "Clocking In...
  // Please do not reload or exit this page" screen), up to 2 minutes. The browser is never
  // closed while that screen is up unless this limit runs out.
  const started = Date.now();
  let until = started + 45000;
  const other = action === 'clock-in' ? ACTIONS['clock-out'].button : ACTIONS['clock-in'].button;
  while (Date.now() < until) {
    await sleep(700);
    const now = await readShift(page);
    const dialog = await agent(page, 'dialog');
    const done = action === 'clock-out' ? now.clockOut : now.clockIn;
    // Proof it went through: the time appears on the card; or, with no times shown and no dialog
    // open (a dialog can hide the card), the card moved on: after clock-in it offers Clock-Out,
    // after clock-out it says the shift is completed. A button merely disappearing is not proof.
    const moved =
      !dialog &&
      !now.found &&
      !now.buttons.some((b) => spec.button.test(b.text)) &&
      (action === 'clock-in' ? now.buttons.some((b) => other.test(b.text)) : now.completed);
    if (!dialog && !done && !moved) {
      // Emapta's API often stumbles at shift change ("Unable to fetch data. Please reload the
      // page."). Waiting does not fix that; reloading does. Go verify once it has stayed a while.
      const failed = rx.loadFailed.test(now.summary || '') || rx.loadFailed.test(await agent(page, 'text').catch(() => ''));
      loadFailedSince = failed ? loadFailedSince || Date.now() : 0;
      if (loadFailedSince && Date.now() - loadFailedSince > 5000) {
        note('My Shift shows "Unable to fetch data" after the press; reloading to check');
        break;
      }
    }
    if (done || moved) {
      const message = done
        ? `Clocked ${action === 'clock-in' ? 'in' : 'out'} at ${done}`
        : `Clocked ${action === 'clock-in' ? 'in' : 'out'}: the card now ${action === 'clock-in' ? `offers "${now.buttons.find((b) => other.test(b.text)).text}"` : 'shows the shift completed'} (no time shown)`;
      note(message);
      return { outcome: 'done', message, image: await page.screenshot({ type: 'png' }), clicked: true, shift: now };
    }
    // A dialog with no buttons has nothing to answer: Emapta's saving screen ("Clocking In...
    // Please do not reload or exit this page", which Flutter may announce only as "Alert").
    // Wait it out and touch nothing, unless it plainly reports an error.
    if (dialog && !dialog.buttons.filter(Boolean).length) {
      if (rx.loginError.test(dialog.text) || rx.loadFailed.test(dialog.text)) {
        throw Object.assign(new Error(`After the press Emapta showed: "${dialog.text.slice(0, 160)}". Check MyEmapta before trying again; the robot will not press twice.`), { clicked: true });
      }
      if (sawWaiting !== dialog.text) {
        note(rx.progressDialog.test(dialog.text) ? `Emapta is saving: "${dialog.text.slice(0, 100)}"; waiting` : `Emapta shows "${dialog.text.slice(0, 100)}" (nothing to answer); waiting`);
        sawWaiting = dialog.text;
      }
      sawProgress = true;
      until = Math.max(until, Math.min(started + 120000, Date.now() + 15000));
      continue;
    }
    // A notice whose every button only closes it ("Done") asks nothing, so closing it cannot clock
    // anything: Emapta's "Clock-out Successful" screen, which may read only as "Alert". Close it
    // (unless it reports an error) and let the card behind it give the proof.
    const shown = dialog ? dialog.buttons.filter(Boolean) : [];
    if (dialog && shown.length && shown.every((t) => rx.dismissButton.test(t))) {
      if (rx.loginError.test(dialog.text) || rx.loadFailed.test(dialog.text)) {
        throw Object.assign(new Error(`After the press Emapta showed: "${dialog.text.slice(0, 160)}". Check MyEmapta before trying again; the robot will not press twice.`), { clicked: true });
      }
      if (dismissed >= 3) {
        throw Object.assign(new Error(`Emapta kept showing a notice after it was closed: "${dialog.text.slice(0, 120)}". Check MyEmapta; the robot will not press twice.`), { clicked: true });
      }
      if (rx.successDialog.test(dialog.text)) sawSuccess = dialog.text;
      note(`Emapta shows a notice: "${dialog.text.slice(0, 160)}" · buttons: ${shown.join(' | ')}; closing it`);
      await pressGuarded(page, exact(shown[0]), { live }).catch((e) => {
        throw Object.assign(e, { afterPress: true });
      });
      note(`LIVE: closed the notice with "${shown[0]}"`);
      dismissed += 1;
      until = Math.max(until, Math.min(started + 120000, Date.now() + 15000));
      continue;
    }
    if (!confirmedDialog) {
      if (dialog) {
        note(`Emapta asked: "${dialog.text.slice(0, 160)}" · buttons: ${dialog.buttons.join(' | ')}`);
        // The holiday question ("Start a shift on a Holiday?", Cancel | Clock In). Flutter may
        // announce it only as "Alert", so it is known by its answers (this action, or Cancel) on a
        // day My Shift marks as a holiday, or by its own words when they can be read.
        const answer = shown.find((t) => spec.button.test(t));
        const holidayAsk =
          action === 'clock-in' &&
          shown.length === 2 &&
          Boolean(answer) &&
          shown.every((t) => t === answer || rx.cancelButton.test(t)) &&
          Boolean(holiday || rx.holiday.test(dialog.text));
        if (holidayAsk) {
          const which = holiday ? ` (My Shift: "${holiday.slice(0, 100)}")` : '';
          if (!confirmHoliday) {
            throw Object.assign(
              new Error(`Emapta asked to confirm clocking in on a holiday${which}, warning that it may need review and cancels approved leave. The robot left the question unanswered and did not clock in: ${holidayWhy || 'this day was not switched on by hand'}. If you are working today, clock in on MyEmapta yourself.`),
              { clicked: true },
            );
          }
          note(`Emapta asks to confirm clocking in on a holiday${which}; confirming, since ${holidayWhy || 'this clock-in was chosen by hand'}`);
          await pressGuarded(page, exact(answer), { live }).catch((e) => {
            throw Object.assign(e, { afterPress: true });
          });
          note(`LIVE: confirmed the holiday prompt with "${answer}"`);
          seen.holiday = true;
          confirmedDialog = true;
          until = Math.max(until, Math.min(started + 120000, Date.now() + 15000));
          continue;
        }
        const aboutThis = spec.button.test(dialog.text) || rx.dialogAboutShift.test(dialog.text);
        const confirm = dialog.buttons.find((t) => rx.confirmButton.test(t) || spec.button.test(t));
        if (!aboutThis || !confirm) {
          throw Object.assign(new Error(`Emapta showed a dialog the robot does not recognise; stopped without answering it: "${dialog.text.slice(0, 120)}" (buttons: ${shown.join(' | ') || 'none'})`), { clicked: true });
        }
        await pressGuarded(page, exact(confirm), { live }).catch((e) => {
          throw Object.assign(e, { afterPress: true });
        });
        note(`LIVE: confirmed with "${confirm}"`);
        confirmedDialog = true;
      }
    }
  }
  const verified = await verifyByReload(page, action, spec, note);
  if (verified) return verified;
  if (sawSuccess) {
    const message = `Clocked ${action === 'clock-in' ? 'in' : 'out'}: Emapta said "${sawSuccess.slice(0, 100)}" (the card did not show the time)`;
    note(message);
    return { outcome: 'done', message, image: await page.screenshot({ type: 'png' }), clicked: true, shift: await readShift(page).catch(() => null) };
  }
  throw Object.assign(
    new Error(`Pressed "${pressed}" but the card did not show a ${spec.verb} time within ${Math.round((until - started) / 1000)}s${sawProgress ? ' (Emapta was still saving)' : ''}, nor after ${RELOADS} reloads. Check MyEmapta before trying again; the robot will not press twice.`),
    { clicked: true },
  );
}

export const RELOADS = 3;

/**
 * After a press the card could not confirm: reload the page (up to RELOADS times) and read it.
 * READ-ONLY: this never presses anything, so a press that did not register is reported, not
 * repeated. Returns the 'done' result once the card shows the action went through; otherwise
 * null, or throws if a fully loaded card plainly shows it did not.
 */
export async function verifyByReload(page, action, spec, note, { loadWaitMs = 30000, pauseMs = 3000 } = {}) {
  const other = action === 'clock-in' ? ACTIONS['clock-out'].button : ACTIONS['clock-in'].button;
  for (let attempt = 1; attempt <= RELOADS; attempt++) {
    if (attempt > 1) await sleep(pauseMs);
    try {
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 });
    } catch (e) {
      note(`Reload ${attempt}/${RELOADS} to verify failed: ${e.message.split('\n')[0]}`);
      continue;
    }
    const until = Date.now() + loadWaitMs;
    let state = 'not loaded';
    while (Date.now() < until) {
      await sleep(1000);
      const now = await readShift(page).catch(() => null);
      if (!now) continue;
      const text = `${now.summary || ''} ${await agent(page, 'text').catch(() => '')}`;
      if (rx.signInScreen.test(text)) { state = 'a sign-in screen'; break; }
      const done = action === 'clock-out' ? now.clockOut : now.clockIn;
      const moved = !now.found && (action === 'clock-in' ? now.buttons.some((b) => other.test(b.text)) : now.completed);
      if (done || moved || (action === 'clock-out' && now.completed)) {
        const message = done
          ? `Clocked ${action === 'clock-in' ? 'in' : 'out'} at ${done} (verified after reload ${attempt})`
          : `Clocked ${action === 'clock-in' ? 'in' : 'out'}: after reload ${attempt} the card ${action === 'clock-in' ? 'offers Clock-Out' : 'shows the shift completed'} (no time shown)`;
        note(message);
        return { outcome: 'done', message, image: await page.screenshot({ type: 'png' }), clicked: true, shift: now };
      }
      if (rx.loadFailed.test(text)) { state = '"Unable to fetch data"'; continue; }
      // Loaded, and the card still offers the same action: the press did not register. Say so
      // plainly; pressing again is the person's call, never the robot's.
      const stillOffered = now.buttons.some((b) => spec.button.test(b.text));
      if ((now.found || stillOffered) && (stillOffered || (action === 'clock-out' ? now.clockIn && !now.clockOut : !now.clockIn))) {
        state = 'still not done'; // keep reading: Emapta may still be catching up
      }
    }
    note(`Reload ${attempt}/${RELOADS}: card ${state === 'not loaded' ? 'did not load' : `showed ${state}`}`);
    if (state === 'still not done' && attempt === RELOADS) {
      throw Object.assign(
        new Error(`After the press and ${RELOADS} reloads, My Shift still shows no ${spec.verb} time: the press may not have registered. Check MyEmapta; the robot will not press twice.`),
        { clicked: true, image: await page.screenshot({ type: 'png' }).catch(() => null) },
      );
    }
  }
  return null;
}
