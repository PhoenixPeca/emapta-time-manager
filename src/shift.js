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
  return { card: raw.card, buttons, ...parseShiftLabel(raw.card || '') };
}

/**
 * Decide what an action would do given the card's state. Never clicks.
 * @returns {{ kind: 'press'|'already-done'|'blocked', reason: string, button?: object }}
 */
export function planShiftAction(action, shift) {
  const spec = ACTIONS[action];
  if (!spec) return { kind: 'blocked', reason: `Unknown action "${action}"` };
  if (!shift.card) return { kind: 'blocked', reason: 'The My Shift card was not found on the dashboard' };
  const button = shift.buttons.find((b) => spec.button.test(b.text));
  const other = shift.buttons.find((b) => !spec.button.test(b.text));

  if (action === 'clock-out') {
    if (shift.clockOut) return { kind: 'already-done', reason: `Already clocked out at ${shift.clockOut}` };
    if (!shift.clockIn) return { kind: 'blocked', reason: 'Not clocked in yet, so there is nothing to clock out of' };
  } else {
    if (shift.clockIn) return { kind: 'already-done', reason: `Already clocked in at ${shift.clockIn}` };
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
  for (let i = 0; i < 20 && !shift.card; i++) {
    await sleep(500);
    shift = await readShift(page);
  }
  note(`My Shift: IN ${shift.clockIn || '--'} · OUT ${shift.clockOut || '--'} · button "${shift.buttons.map((b) => b.text).join('", "') || 'none'}"`);
  const plan = planShiftAction(action, shift);

  if (plan.kind === 'blocked') throw new Error(`${spec.label} not possible: ${plan.reason}`);
  if (plan.kind === 'already-done') {
    note(plan.reason);
    return { outcome: 'already-done', message: plan.reason, image: await page.screenshot({ type: 'png' }), clicked: false, shift };
  }

  if (!live) {
    await markButton(page, plan.button, 'Dry run · not pressed');
    const image = await page.screenshot({ type: 'png' });
    await unmark(page);
    const message = `Dry run: found "${plan.button.text}", not pressed · IN ${shift.clockIn || '--'} · OUT ${shift.clockOut || '--'}`;
    note(message);
    return { outcome: 'rehearsed', message, image, clicked: false, shift };
  }

  // LIVE. One press of the card's button, then confirm only a dialog that is clearly about this action.
  // From the moment a press is attempted, any failure counts as "may have been pressed" (clicked:
  // true), unless the guard proved nothing was clicked. Nothing upstream ever retries such a run.
  if (opts.aborted?.()) throw Object.assign(new Error('Run was stopped before pressing'), { notClicked: true });
  try {
    return await pressAndConfirm(page, action, spec, { live, note });
  } catch (e) {
    if (e.notClicked && !e.afterPress) throw e;
    throw Object.assign(e, { clicked: true });
  }
}

async function pressAndConfirm(page, action, spec, { live, note }) {
  const pressed = await pressGuarded(page, spec.button, { live });
  note(`LIVE: pressed "${pressed}"`);
  let confirmedDialog = false;
  let sawProgress = false;
  const until = Date.now() + 45000;
  while (Date.now() < until) {
    await sleep(700);
    const now = await readShift(page);
    const done = action === 'clock-out' ? now.clockOut : now.clockIn;
    if (done) {
      const message = `Clocked ${action === 'clock-in' ? 'in' : 'out'} at ${done}`;
      note(message);
      return { outcome: 'done', message, image: await page.screenshot({ type: 'png' }), clicked: true, shift: now };
    }
    if (!confirmedDialog) {
      const dialog = await agent(page, 'dialog');
      // Emapta shows a progress dialog with no buttons ("Clocking Out... Please do not reload or
      // exit this page") while it saves. That is not a question: wait it out, touch nothing.
      if (dialog && !dialog.buttons.filter(Boolean).length && rx.progressDialog.test(dialog.text)) {
        if (!sawProgress) note(`Emapta is saving: "${dialog.text.slice(0, 100)}"; waiting`);
        sawProgress = true;
        continue;
      }
      if (dialog) {
        note(`Emapta asked: "${dialog.text.slice(0, 160)}" · buttons: ${dialog.buttons.join(' | ')}`);
        const aboutThis = spec.button.test(dialog.text) || rx.dialogAboutShift.test(dialog.text);
        const confirm = dialog.buttons.find((t) => rx.confirmButton.test(t) || spec.button.test(t));
        if (!aboutThis || !confirm) {
          throw Object.assign(new Error(`Emapta showed a dialog the robot does not recognise; stopped without answering it: "${dialog.text.slice(0, 120)}"`), { clicked: true });
        }
        await pressGuarded(page, new RegExp(`^${confirm.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`), { live }).catch((e) => {
          throw Object.assign(e, { afterPress: true });
        });
        note(`LIVE: confirmed with "${confirm}"`);
        confirmedDialog = true;
      }
    }
  }
  throw Object.assign(
    new Error(`Pressed "${pressed}" but the card did not show a ${spec.verb} time within 45s. Check MyEmapta before trying again; the robot will not press twice.`),
    { clicked: true },
  );
}
