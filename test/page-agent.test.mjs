// The page agent in a real (headless) Chromium, against two versions of the same screens:
//  1. Flutter-style markup, as MyEmapta serves today (flt-semantics nodes, aria-labels);
//  2. a "redesign": different tags, classes, ids, colours and card title, native buttons and a
//     shadow-DOM login form.
// The robot must read both the same way, and must still refuse to press an ambiguous button.
// Skipped when no Chromium is installed (npx playwright install chromium).
import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { agent } from '../src/page-agent.js';
import { readShift, planShiftAction } from '../src/shift.js';
import { preferred, rx, site } from '../src/site.js';

let browser = null;
try {
  browser = await chromium.launch({ headless: true });
} catch {
  /* no browser: tests below skip */
}
const skip = browser ? false : 'Chromium not installed';
test.after(() => browser?.close());

const page = async (html) => {
  const p = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await p.setContent(`<!doctype html><meta charset="utf-8"><style>
    flutter-view, flt-glass-pane, flt-semantics-host, flt-semantics, flt-semantics-placeholder, flt-text-editing-host { display: block; position: absolute; }
  </style>${html}`);
  return p;
};
const at = (l, t, w = 300, h = 40) => `style="left:${l}px;top:${t}px;width:${w}px;height:${h}px"`;

// ---- Fixtures -------------------------------------------------------------------------------
const FLUTTER_LOGIN = `
  <flutter-view ${at(0, 0, 1440, 900)}><flt-glass-pane ${at(0, 0, 1440, 900)}></flt-glass-pane></flutter-view>
  <flt-text-editing-host><input class="flt-text-editing" ${at(100, 100)}></flt-text-editing-host>
  <flt-semantics-host ${at(0, 0, 1440, 900)}>
    <flt-semantics ${at(100, 40, 300, 20)}>Sign in to Emapta</flt-semantics>
    <flt-semantics aria-label="Username" ${at(100, 100)}><input data-semantics-role="text-field" style="width:300px;height:40px"></flt-semantics>
    <flt-semantics aria-label="Password" ${at(100, 160)}><input type="password" style="width:300px;height:40px"></flt-semantics>
    <flt-semantics role="checkbox" aria-checked="false" aria-label="Remember this device" ${at(100, 220, 200, 20)}></flt-semantics>
    <flt-semantics role="button" aria-label="Forgot password?" ${at(100, 260, 150, 20)}></flt-semantics>
    <flt-semantics role="button" aria-label="Continue" ${at(100, 300, 300, 44)}></flt-semantics>
  </flt-semantics-host>
  <flt-semantics-placeholder role="button" aria-label="Enable accessibility" onclick="this.remove()" ${at(-1, -1, 1, 1)}></flt-semantics-placeholder>`;

const FLUTTER_DASHBOARD = `
  <flt-semantics-host ${at(0, 0, 1440, 900)}>
    <flt-semantics aria-label="Attendance 95%" ${at(40, 100, 300, 80)}></flt-semantics>
    <flt-semantics aria-label="My Shift Regular IN: 7:31 AM OUT: --" ${at(980, 100, 420, 120)}></flt-semantics>
    <flt-semantics role="button" aria-label="Clock-Out to end your shift" onclick="this.dataset.pressed=(+this.dataset.pressed||0)+1" ${at(997, 252, 403, 52)}></flt-semantics>
  </flt-semantics-host>`;

// The same screens after a redesign: nothing the old markup had in common except the words.
const REDESIGNED_LOGIN = `
  <style>.c-91x { background: #0a7; color: #fff; border-radius: 99px } #f-22 { border: 2px dashed hotpink }</style>
  <h1 class="ttl-7">Sign in to Emapta</h1>
  <x-login></x-login>
  <script>
    customElements.define('x-login', class extends HTMLElement {
      constructor() {
        super();
        this.attachShadow({ mode: 'open' }).innerHTML = \`
          <form>
            <label for="u">Username</label><input id="u" class="inp-3" style="display:block;width:300px;height:36px">
            <label>Password <input id="f-22" type="password" style="display:block;width:300px;height:36px"></label>
            <label><input type="checkbox"> Keep me signed in</label>
            <a href="#" class="lnk">Forgot password?</a>
            <button type="button" class="c-91x" id="go-btn-a8">Next</button>
          </form>\`;
      }
    });
  </script>`;

const REDESIGNED_DASHBOARD = `
  <style>.tile-z { padding: 12px; background: linear-gradient(#123, #456); color: #fe0 } .b-77 { background: purple }</style>
  <main>
    <div class="tile-z" id="a1"><h2>Attendance</h2><p>95%</p></div>
    <section class="tile-z" id="shift-card-v3">
      <h2>Today's Shift</h2>
      <dl><dt>IN:</dt><dd>7:31 AM</dd><dt>OUT:</dt><dd>--</dd></dl>
      <button class="b-77" id="btn-co-x" onclick="this.dataset.pressed=(+this.dataset.pressed||0)+1">Clock out</button>
    </section>
  </main>`;

// ---- Tests ----------------------------------------------------------------------------------
test('login screen reads the same in Flutter markup and after a redesign', { skip }, async () => {
  for (const [name, html] of [['flutter', FLUTTER_LOGIN], ['redesigned', REDESIGNED_LOGIN]]) {
    const p = await page(html);
    const s = await agent(p, 'scan');
    const text = s.fields.filter((f) => f.type !== 'password');
    const pw = s.fields.filter((f) => f.type === 'password');
    assert.equal(text.length, 1, `${name}: one username field (the framework's mirror input is not a second field)`);
    assert.equal(pw.length, 1, `${name}: one password field`);
    assert.match(text[0].label, /username/i, name);
    const primary = preferred(s.buttons.filter((b) => !/forgot/i.test(b.text)), site.text.primaryButton);
    assert.ok(primary, `${name}: primary button found`);
    assert.ok(s.checks.some((c) => /remember|keep me/i.test(c.text)), `${name}: trust-device box found`);
    assert.ok(!s.buttons.some((b) => /enable accessibility/i.test(b.text)), `${name}: accessibility switch is not listed`);
    await p.close();
  }
});

test('the Flutter reading matches the old Flutter-only reader', { skip }, async () => {
  const p = await page(FLUTTER_LOGIN);
  const now = await agent(p, 'scan');
  // The reader this replaced, kept here as the reference for today's markup.
  const old = await p.evaluate(() => {
    const vis = (el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const label = (el) => (el?.getAttribute('aria-label') || el?.textContent || '').replace(/\s+/g, ' ').trim();
    return {
      texts: [...document.querySelectorAll('flt-semantics')].filter((e) => !e.querySelector('flt-semantics') && vis(e)).map(label).filter(Boolean),
      buttons: [...document.querySelectorAll('flt-semantics[role=button]')].filter(vis).map(label),
      fields: [...document.querySelectorAll('flt-semantics input, flt-semantics textarea, input[data-semantics-role="text-field"]')]
        .filter(vis)
        .map((e) => ({ type: e.type || 'text', label: label(e.closest('flt-semantics')) || label(e) })),
      checks: [...document.querySelectorAll('flt-semantics[role=checkbox], flt-semantics[role=switch]')].filter(vis).map(label),
    };
  });
  assert.deepEqual(now.buttons.map((b) => b.text), old.buttons);
  assert.deepEqual(now.fields.map((f) => ({ type: f.type, label: f.label })), old.fields);
  assert.deepEqual(now.checks.map((c) => c.text), old.checks);
  assert.deepEqual(now.texts, old.texts);
  await p.close();
});

test('My Shift reads, plans and presses the same in Flutter markup and after a redesign', { skip }, async () => {
  for (const [name, html] of [['flutter', FLUTTER_DASHBOARD], ['redesigned', REDESIGNED_DASHBOARD]]) {
    const p = await page(html);
    const shift = await readShift(p);
    assert.equal(shift.clockIn, '7:31 AM', name);
    assert.equal(shift.clockOut, null, name);
    const plan = planShiftAction('clock-out', shift);
    assert.equal(plan.kind, 'press', `${name}: ${plan.reason}`);
    assert.equal(planShiftAction('clock-in', shift).kind, 'already-done', name);
    const res = await agent(p, 'press', { pattern: site.text.clockOutButton[0] });
    assert.equal(res.ok, true, name);
    assert.equal(await p.evaluate(() => document.querySelector('[data-pressed]')?.dataset.pressed), '1', `${name}: pressed exactly once`);
    const text = await agent(p, 'text');
    assert.match(text, /attendance/i, name);
    await p.close();
  }
});

test('two matching buttons: nothing is pressed', { skip }, async () => {
  const p = await page(`${REDESIGNED_DASHBOARD}<button onclick="this.dataset.pressed=1">Clock-out now</button>`);
  const res = await agent(p, 'press', { pattern: site.text.clockOutButton[0] });
  assert.deepEqual(res, { ok: false, count: 2 });
  assert.equal(await p.evaluate(() => document.querySelectorAll('[data-pressed]').length), 0);
  await p.close();
});

test('dialogs are found by role, in Flutter markup and as a native <dialog>', { skip }, async () => {
  const flutter = await page(`<flt-semantics role="dialog" aria-label="Clock out now?" ${at(500, 300, 400, 200)}>
      <flt-semantics role="button" aria-label="Cancel" ${at(520, 440, 100, 40)}></flt-semantics>
      <flt-semantics role="button" aria-label="Yes" ${at(760, 440, 100, 40)}></flt-semantics></flt-semantics>`);
  assert.deepEqual(await agent(flutter, 'dialog'), { text: 'Clock out now?', buttons: ['Cancel', 'Yes'] });
  const native = await page(`<dialog open aria-label="Clock out now?" class="m-1"><p>Are you sure?</p><button class="q">Cancel</button><button class="z">Yes</button></dialog>`);
  assert.deepEqual(await agent(native, 'dialog'), { text: 'Clock out now? Are you sure?', buttons: ['Cancel', 'Yes'] });
  await flutter.close();
  await native.close();
});

test('text hidden with display:none (MyEmapta\'s crash fallback) is not read as on the page', { skip }, async () => {
  // Copied from MyEmapta's index.html: shown only when the app adds an "error" class.
  const fallback = `<style>.error-boundary { display: none } .error .error-boundary { display: block }</style>
    <div class="error-boundary"><h2>Something went wrong</h2><p>Please refresh the page or try again later.</p></div>`;
  const p = await page(`${fallback}${FLUTTER_DASHBOARD}`);
  const text = await agent(p, 'text');
  assert.doesNotMatch(text, rx.loadFailed);
  assert.match(text, /My Shift/);
  // When the app really crashes, the fallback shows and is read.
  await p.evaluate(() => document.body.classList.add('error'));
  assert.match(await agent(p, 'text'), rx.loadFailed);
  await p.close();
});

test('clock-in window card (no IN/OUT row, one big button) reads and plans a press', { skip }, async () => {
  const BTN = `<flt-semantics role="button" aria-label="Clock-In to start your shift" ${at(997, 184, 403, 52)}></flt-semantics>`;
  const shapes = {
    // The card as one labelled node holding the button...
    labelled: `<flt-semantics-host ${at(0, 0, 1440, 900)}>
      <flt-semantics aria-label="Attendance All good!" ${at(113, 168, 264, 120)}></flt-semantics>
      <flt-semantics ${at(981, 96, 435, 164)}><flt-semantics ${at(997, 116, 300, 24)}>My Shift Timebound: 7:00 AM - 4:00 PM It's time to start your shift</flt-semantics>${BTN}</flt-semantics>
    </flt-semantics-host>`,
    // ...or loose pieces with no card container.
    flat: `<flt-semantics-host ${at(0, 0, 1440, 900)}>
      <flt-semantics aria-label="Attendance All good!" ${at(113, 168, 264, 120)}></flt-semantics>
      <flt-semantics ${at(997, 116, 80, 24)}>My Shift</flt-semantics>
      <flt-semantics ${at(1200, 116, 200, 24)}>Timebound: 7:00 AM - 4:00 PM</flt-semantics>
      <flt-semantics ${at(997, 150, 300, 24)}>It's time to start your shift</flt-semantics>${BTN}
    </flt-semantics-host>`,
  };
  for (const [name, html] of Object.entries(shapes)) {
    const p = await page(html);
    const shift = await readShift(p);
    assert.equal(shift.found, false, `${name}: no times shown`);
    assert.deepEqual(shift.buttons.map((b) => b.text), ['Clock-In to start your shift'], name);
    assert.equal(planShiftAction('clock-in', shift).kind, 'press', name);
    assert.equal(planShiftAction('clock-out', shift).kind, 'blocked', name);
    if (name === 'labelled') assert.match(shift.summary, /time to start your shift/, name);
    await p.close();
  }
});

test('Emapta\'s saving dialog, labelled only "Alert", is read with its message', { skip }, async () => {
  // As on 3 Dec 6:44 AM: a Flutter AlertDialog whose label is "Alert", spinner and text inside.
  const p = await page(`<flt-semantics role="dialog" aria-label="Alert" ${at(490, 350, 460, 200)}>
      <flt-semantics ${at(650, 460, 140, 30)}>Clocking In...</flt-semantics>
      <flt-semantics ${at(570, 500, 300, 30)}>Please do not reload or exit this page</flt-semantics></flt-semantics>`);
  const d = await agent(p, 'dialog');
  assert.deepEqual(d.buttons, []);
  assert.match(d.text, /^Alert Clocking In\.\.\. Please do not reload/);
  assert.match(d.text, rx.progressDialog);
  await p.close();
});
