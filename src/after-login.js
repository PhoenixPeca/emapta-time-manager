// What happens once the robot is inside MyEmapta HCM.
// For now this is deliberately read-only: it never clicks anything on the dashboard, so it
// cannot time in or time out by accident. Time-in/time-out logic will be added here later.
// Return the image to deliver plus a short message; the runner sends it to Pushover.

import { agent } from './page-agent.js';
import { HCM_HOST, rx } from './site.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Flutter draws to a canvas; its accessibility layer carries the page's text. The wording the
// checks below look for lives in the site profile (site.js).
const screenText = (page) => agent(page, 'text').catch(() => '');

const LOAD_FAILED = rx.loadFailed;
const shiftReady = (text) => rx.shiftIn.test(text) && rx.shiftOut.test(text);
const CARDS_READY = rx.dashboardLoaded;

/** Wait until the dashboard's data has loaded, or until Emapta shows it failed to. */
async function waitForDashboard(page, timeoutMs) {
  const until = Date.now() + timeoutMs;
  let failedSince = 0;
  let cardsSince = 0;
  let shiftSince = 0;
  let text = '';
  while (Date.now() < until) {
    text = await screenText(page);
    if (LOAD_FAILED.test(text)) {
      // Give Emapta a moment in case it recovers on its own, then call the attempt failed.
      failedSince ||= Date.now();
      if (Date.now() - failedSince > 3000) {
        const what = text.match(LOAD_FAILED)[0];
        return { ok: false, reason: `Emapta could not load the dashboard data ("${what}")` };
      }
    } else {
      failedSince = 0;
      if (CARDS_READY.test(text)) {
        if (shiftReady(text)) return { ok: true };
        // Rest days may show My Shift without an IN/OUT row; accept once the cards have settled.
        cardsSince ||= Date.now();
        if (Date.now() - cardsSince > 4000) return { ok: true };
      } else if (shiftReady(text)) {
        // My Shift's IN/OUT row is live data from Emapta's API, so it alone shows the data loaded.
        // Without the other cards' wording, give the page a few seconds to show an error first.
        shiftSince ||= Date.now();
        if (Date.now() - shiftSince > 5000) return { ok: true, degraded: 'Dashboard data loaded (My Shift shown; the Attendance card was not found)' };
      } else {
        shiftSince = 0;
      }
    }
    await sleep(300);
  }
  // The wording that signals "loaded" may have changed. If the page is plainly the dashboard
  // (its markers and the shift times are there) and shows no load error, carry on and say so.
  if (!LOAD_FAILED.test(text) && rx.dashboardMarkers.test(text) && shiftReady(text)) {
    return { ok: true, degraded: 'The dashboard looked different than expected but showed My Shift; continuing' };
  }
  return { ok: false, reason: 'The dashboard data did not finish loading within 25s' };
}

// Read the page's text until it matches, or time out.
async function waitForText(page, pattern, timeoutMs) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    const text = await screenText(page);
    if (pattern.test(text)) return true;
    await sleep(300);
  }
  return false;
}

/**
 * @param {{ page: import('playwright').Page, settleMs: number, note: (msg:string)=>void }} ctx
 * @returns {Promise<{ image: Buffer, imageType: string, message: string }>}
 */
export async function afterLogin({ page, settleMs, note }) {
  // The dashboard paints its "My Account" cards last; go as soon as they are there,
  // then give images a brief moment (network quiet, capped) before capturing.
  const t0 = Date.now();
  // Wait for real data: My Shift's IN/OUT row and the Attendance card, with no load-error message.
  // Emapta's API sometimes fails ("Some data failed to load", "Unable to fetch data"); that
  // attempt is failed as retryable so the runner can run the pipeline again.
  const state = await waitForDashboard(page, 25000);
  if (!state.ok) {
    const image = await page.screenshot({ type: 'png' }).catch(() => null);
    throw Object.assign(new Error(state.reason), { retryable: true, image });
  }
  if (state.degraded) note(state.degraded);
  const t1 = Date.now();
  const quiet = await page.waitForLoadState('networkidle', { timeout: 4000 }).then(() => true, () => false);
  await sleep(settleMs);
  note(`Dashboard cards in ${((t1 - t0) / 1000).toFixed(1)}s, network ${quiet ? 'quiet' : 'still busy'} after ${((Date.now() - t1) / 1000).toFixed(1)}s more`);

  // Never deliver a sign-in or verification screen as "the dashboard".
  const host = new URL(page.url()).host;
  const text = await screenText(page);
  if (host !== HCM_HOST) {
    throw new Error(`Refusing to send: the page is ${host}, not the MyEmapta dashboard`);
  }
  if (rx.signInScreen.test(text)) {
    throw new Error('Refusing to send: the page still shows a sign-in or verification screen, not the dashboard');
  }
  if (!rx.dashboardMarkers.test(text)) {
    throw new Error('Refusing to send: no dashboard content (Attendance / My Shift) found on the page');
  }

  // One capture. Flutter renders to canvas, so a full-page capture adds nothing.
  const png = await page.screenshot({ type: 'png' });
  // Pushover takes up to 5 MB; a 1440x900 dashboard PNG is far below that, but stay safe.
  const tooBig = png.length > 4.5 * 1024 * 1024;
  const image = tooBig ? await page.screenshot({ type: 'jpeg', quality: 85 }) : png;

  return {
    png,
    image,
    imageType: tooBig ? 'image/jpeg' : 'image/png',
    message: `MyEmapta dashboard · ${new Date().toLocaleString('en-PH', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Manila' })}`,
  };
}
