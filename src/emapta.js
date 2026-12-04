// MyEmapta HCM and its identity provider are both Flutter web apps: they paint to a canvas and
// expose controls only through their accessibility layer. Everything here reads that layer by
// role and accessible name (see page-agent.js) and matches names against the site profile
// (site.js), then drives the page with real mouse and keyboard input. Nothing depends on CSS
// classes, element ids, colours or layout.
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import { config, PROFILE_DIR } from './config.js';
import { applyIdentity, resolveIdentity } from './browser-identity.js';
import { agent } from './page-agent.js';
import { HCM_HOST, hostOf, isDashboardRoute, isLoginHost, knownLoginOrigins, preferred, routeOf, rx, site } from './site.js';

const route = routeOf;
// Says which site-profile entry to extend when the page no longer matches it.
const hint = (key) => ` (looked for ${key} like "${site.text[key][0]}"; if Emapta changed its wording, add the new wording to text.${key} in data/site.json)`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Tag an error with the step whose input Emapta rejected, so the run blames the right frame.
const blame = (err, phase) => Object.assign(err, { step: { 'username-submitted': 'username', 'password-submitted': 'password', 'code-submitted': 'code' }[phase] });

/**
 * What the network settings add to a Chromium launch: the proxy, and a WebRTC policy that keeps
 * WebRTC from reaching out around it (which would reveal the host's own address).
 * Throws (fatal, never retried) when the settings are invalid: never connect directly instead.
 */
export function networkLaunchOptions(network = config.network) {
  if (network.error) throw Object.assign(new Error(`Network setting: ${network.error}`), { fatal: true, step: 'open' });
  if (!network.proxy) return { args: [] };
  return { proxy: { ...network.proxy }, args: ['--force-webrtc-ip-handling-policy=disable_non_proxied_udp'] };
}

// Answers {"IsTor":true|false,"IP":"…"} for whoever asks: says which address sites see.
export const EXIT_CHECK_URL = 'https://check.torproject.org/api/ip';

/**
 * With a proxy set, confirm traffic really leaves through it before MyEmapta is opened, and say
 * from where. In Tor mode (TOR_EXIT_COUNTRIES set) a non-Tor exit stops the run. Tor itself only
 * builds circuits through exits in those countries (tor/entrypoint.sh: ExitNodes, StrictNodes).
 * Failures are retryable: nothing has been opened, typed or pressed yet.
 */
export async function checkExit(ctx, note, network = config.network) {
  if (!network.proxy) return null;
  const tor = network.torExitCountries.length > 0;
  const what = tor ? 'Tor' : `The proxy (${network.proxy.server})`;
  const page = await ctx.newPage();
  try {
    let body;
    try {
      const res = await page.goto(EXIT_CHECK_URL, { waitUntil: 'domcontentloaded', timeout: 45000 });
      body = JSON.parse(await res.text());
    } catch (e) {
      throw Object.assign(new Error(`${what} is not reachable or not working (${e.message.split('\n')[0]}); MyEmapta was not opened`), { retryable: true, step: 'open' });
    }
    const ip = typeof body?.IP === 'string' ? body.IP : 'unknown address';
    if (tor && body?.IsTor !== true) {
      throw Object.assign(new Error(`Traffic is leaving from ${ip}, which is not a Tor exit; MyEmapta was not opened`), { retryable: true, step: 'open' });
    }
    const where = tor ? `Tor exit ${ip} (allowed: ${network.torExitCountries.map((c) => c.toUpperCase()).join(', ')})` : `proxy ${network.proxy.server}, exit ${ip}${body?.IsTor ? ' (Tor)' : ''}`;
    note(`Network: ${where}`);
    return { ip, isTor: body?.IsTor === true };
  } finally {
    await page.close().catch(() => {});
  }
}

export async function launch(note = () => {}) {
  // A container restart leaves Chromium's lock files behind with a dead hostname/PID,
  // which makes the next launch think the profile is in use. Only one run happens at a time.
  for (const f of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) {
    fs.rmSync(path.join(PROFILE_DIR, f), { force: true });
  }
  const net = networkLaunchOptions();
  const identity = await resolveIdentity(note);
  const ctx = await chromium.launchPersistentContext(PROFILE_DIR, {
    // No crash reports (they pile up on disk and are never sent), and a capped page cache.
    args: ['--disable-dev-shm-usage', '--lang=en-US', '--accept-lang=en-US,en', '--disable-crash-reporter', '--disable-breakpad', '--disk-cache-size=67108864', ...net.args],
    // BROWSER_PROXY: every request the browser makes goes through it (DNS too, for socks5), and
    // with it set Chromium never falls back to a direct connection.
    ...(net.proxy ? { proxy: net.proxy } : {}),
    // Full Chromium in new-headless mode: the minimal headless shell brands itself "HeadlessChrome".
    channel: 'chromium',
    headless: config.headless,
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 1,
    timezoneId: config.timezone,
    userAgent: identity.userAgent,
  });
  // Every page, including Emapta's login popup, presents as Chrome on Windows 11.
  const applied = new WeakSet();
  const apply = async (page) => {
    if (applied.has(page)) return;
    applied.add(page);
    await applyIdentity(page, identity).catch(() => {});
  };
  ctx.on('page', apply);
  // A popup's first request leaves before its identity override can attach, and Chrome stamps
  // that request's Sec-CH-UA itself. Open popups blank, then navigate once the override is in place.
  // The page still receives the same window object, so OAuth popups keep working.
  await ctx.addInitScript(() => {
    const open = window.open.bind(window);
    window.open = (url, target, features) => {
      if (!url || url === 'about:blank') return open(url, target, features);
      // An empty URL gives Chrome's initial empty document, which the first navigation replaces
      // (an explicit about:blank would stay in history).
      const w = open('', target, features);
      if (!w) return w;
      setTimeout(() => {
        try {
          // replace(), not href: the blank page must not stay in the popup's history, or the
          // site's own Back button lands on it.
          w.location.replace(new URL(url, location.href).href);
        } catch {
          /* popup closed */
        }
      }, 400);
      return w;
    };
  });
  await Promise.all(ctx.pages().map(apply));
  note(`Browser identity: Chrome ${identity.userAgentMetadata.fullVersion} on Windows 11 (x64)`);
  return ctx;
}

/** What the page shows: buttons, fields, checkboxes and text, by role and accessible name. */
export async function readScreen(page) {
  return agent(page, 'scan');
}

// Hosts are compared exactly: the login popup's address carries the HCM address as its redirect_uri.

// What the focused text field holds, to check that typing went in.
const editingValue = (page) => agent(page, 'editorValue').catch(() => null);

// Focus a text field. A DOM click on its accessibility node triggers Flutter's tap action
// reliably on every OS; a bare synthetic mouse click does not on Linux (Docker). Attempts
// alternate between the two, so either one working is enough.
async function focusField(page, field, attempt) {
  // Flutter only opens its text editor in the focused window; the login popup competes with HCM.
  await page.bringToFront().catch(() => {});
  if (attempt % 2 === 1) {
    // Tap the text field nearest the field's centre, not whatever wrapper sits under that point.
    const ok = await agent(page, 'tapField', { x: field.x, y: field.y }).catch(() => false);
    if (ok) return;
  }
  await page.mouse.move(field.x, field.y);
  await page.mouse.down();
  await sleep(120);
  await page.mouse.up();
}

async function typeInto(page, field, value) {
  for (let attempt = 1; attempt <= 4; attempt++) {
    await focusField(page, field, attempt);
    await sleep(300 * attempt);
    await page.keyboard.press('ControlOrMeta+A');
    await page.keyboard.press('Backspace');
    await page.keyboard.type(value, { delay: 35 });
    await sleep(250);
    const got = await editingValue(page);
    if (got === value) return true;
  }
  return false;
}

async function pressPrimary(page, screen) {
  const btn = preferred(screen.buttons.filter((b) => !rx.notPrimaryButton.test(b.text)), site.text.primaryButton);
  if (btn) await page.mouse.click(btn.x, btn.y);
  else await page.keyboard.press('Enter');
  return btn?.text || 'Enter';
}

async function tickTrustDevice(page, screen) {
  for (const c of screen.checks) {
    if (!c.checked && rx.trustDevice.test(c.text)) await page.mouse.click(c.x, c.y);
  }
}

/** A logged-in HCM page: on the HCM host, past intro/callback, with content and no login button. */
async function findDashboard(ctx) {
  for (const page of ctx.pages()) {
    if (page.isClosed() || hostOf(page.url()) !== HCM_HOST) continue;
    if (!isDashboardRoute(route(page.url()))) continue;
    const s = await readScreen(page).catch(() => null);
    if (s && s.texts.length > 3 && !s.buttons.some((b) => rx.loginButton.test(b.text))) return page;
  }
  return null;
}

/** Wait until the web app has started: its framework root, or any control or text, is there. */
async function waitForApp(page) {
  const until = Date.now() + 60000;
  while (Date.now() < until) {
    if (await agent(page, 'ready').catch(() => false)) {
      await sleep(300);
      return;
    }
    await sleep(300);
  }
  throw new Error(`MyEmapta did not start: ${hostOf(page.url()) || 'the page'} showed nothing readable within 60s`);
}

/**
 * Bring the context to a logged-in HCM page.
 * @param {import('playwright').BrowserContext} ctx
 * @param {{ step:(key:string,status:string,detail?:string)=>void, shot:(key:string,page:any)=>Promise<void>, note:(msg:string)=>void, getCode:()=>Promise<string> }} io
 * @returns {Promise<{page: import('playwright').Page, sessionReused: boolean}>}
 */
export async function reachDashboard(ctx, io) {
  const { step, shot, note, getCode } = io;
  const page = ctx.pages()[0] || (await ctx.newPage());

  step('open', 'active');
  await checkExit(ctx, note);
  await page.goto(config.emapta.url, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await waitForApp(page);

  // The app may sit on #/dashboard briefly before redirecting to #/intro, so require a stable read.
  let verdict = null;
  let hits = 0;
  for (let i = 0; i < 75 && !verdict; i++) {
    const s = await readScreen(page).catch(() => null);
    if (s?.buttons.some((b) => rx.loginButton.test(b.text))) verdict = 'login';
    else if (await findDashboard(ctx)) verdict = ++hits >= 2 ? 'dashboard' : null;
    else hits = 0;
    if (!verdict) await sleep(400);
  }
  await shot('open', page);
  if (verdict === 'dashboard') {
    step('open', 'done', 'Session valid');
    return { page, sessionReused: true };
  }
  if (verdict !== 'login') {
    throw new Error(`HCM loaded but showed neither the login screen nor the dashboard${hint('loginButton')}`);
  }
  step('open', 'done', 'Login required');

  if (!config.emapta.username || !config.emapta.password) throw new Error('EMAPTA_USERNAME / EMAPTA_PASSWORD are not set');

  // Stale site data from an earlier login leaves the identity app unable to take keyboard
  // input. Clear its storage (not cookies, which may hold a "remember this device" flag).
  try {
    const cdp = await ctx.newCDPSession(page);
    for (const origin of knownLoginOrigins()) {
      await cdp.send('Storage.clearDataForOrigin', {
        origin,
        storageTypes: 'local_storage,indexeddb,cache_storage,service_workers,websql,file_systems,shader_cache',
      });
    }
    await cdp.detach();
  } catch {
    note('Could not clear old login-page data; continuing');
  }

  // Open Emapta's login popup from the HCM tab. The HCM tab waits on this exact popup for the
  // sign-in result, so the popup is never reloaded: to start over, it is closed and reopened.
  const findLoginButton = async (timeoutMs) => {
    const until = Date.now() + timeoutMs;
    while (Date.now() < until) {
      const screen = await readScreen(page).catch(() => null);
      const btn = screen && preferred(screen.buttons, site.text.loginButton);
      if (btn) return btn;
      await sleep(400);
    }
    return null;
  };
  const openPopup = async ({ reloadHcm = false } = {}) => {
    let btn = reloadHcm ? null : await findLoginButton(8000);
    if (!btn) {
      // HCM stays on "Please wait while loading" after its popup closes; reload it.
      if (!reloadHcm) note('HCM did not return to its login button; reloading HCM');
      await page.goto(config.emapta.url, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await waitForApp(page);
      btn = await findLoginButton(30000);
    }
    if (!btn) throw new Error(`The HCM login button did not appear${hint('loginButton')}`);
    const popupPromise = ctx.waitForEvent('page', { timeout: 15000 }).catch(() => null);
    await page.mouse.click(btn.x, btn.y);
    const popup = (await popupPromise) || page;
    if (popup !== page) {
      await popup.waitForURL((u) => isLoginHost(hostOf(u.toString())), { timeout: 20000 }).catch(() => {});
      // Do not touch the login app until it has finished starting: switching on its
      // accessibility layer earlier leaves Flutter's text fields unable to take typing.
      // The signal is the first field taking focus (about 2.5-3 s after the app appears,
      // cached or not). Checking for it does not switch the accessibility layer on.
      const t0 = Date.now();
      let ready = false;
      while (!ready && Date.now() - t0 < 12000) {
        ready = await agent(popup, 'focusSignal').catch(() => false);
        if (!ready) await sleep(250);
      }
      if (!ready) await sleep(3000);
      note(`Login page ready in ${((Date.now() - t0) / 1000).toFixed(1)}s${ready ? '' : ' (no focus signal; waited)'}`);
    }
    for (let i = 0; i < 60; i++) {
      const sc = await readScreen(popup).catch(() => null);
      if (sc && (sc.fields.length || sc.buttons.length) && !rx.loading.test(sc.all)) break;
      await sleep(300);
    }
    await sleep(500);
    return popup;
  };
  let idp = await openPopup();

  // Start the sign-in over from a clean slate: a half-finished login (password accepted, code
  // never entered) is held by Emapta's login session cookie and makes every new popup reopen
  // that stale code screen, where the fields stop taking input. Clearing it gives a fresh login.
  const restartSignIn = async (reason) => {
    await ctx.clearCookies({ domain: new URL(site.apiOrigin).host }).catch(() => {});
    try {
      const cdp = await ctx.newCDPSession(page);
      for (const origin of [...knownLoginOrigins(), site.apiOrigin]) {
        await cdp.send('Storage.clearDataForOrigin', { origin, storageTypes: 'all' });
      }
      await cdp.detach();
    } catch {
      /* best effort */
    }
    // The runner relaunches the browser and calls reachDashboard again.
    throw Object.assign(new Error(reason), { restart: true });
  };

  const done = { username: false, password: false, code: false };
  let phase = 'username';
  let phaseSince = Date.now();
  let typeFailures = 0;
  let passwordSentThisRun = false;
  // Flutter sometimes never opens its text editor. After three misses, close the popup and start
  // the sign-in again from HCM (twice at most) before giving up on the field.
  const onTypeFailure = async (what) => {
    typeFailures += 1;
    if (typeFailures < 3) return sleep(1500);
    await restartSignIn(`Typing into the ${what} field did not take`);
  };
  step('username', 'active');
  const deadline = Date.now() + config.emapta.loginTimeoutMs;

  let lastReport = Date.now();
  let strayFor = 0;
  while (Date.now() < deadline) {
    if (Date.now() - lastReport > 15000) {
      lastReport = Date.now();
      // Where every page sits while we wait (address without query, which can hold auth codes).
      for (const p of ctx.pages()) {
        if (p.isClosed()) continue;
        const u = new URL(p.url());
        const r = route(p.url());
        const sc = await readScreen(p).catch(() => null);
        note(`Waiting · ${p === idp ? 'login popup' : 'HCM tab'} at ${u.host}${u.pathname}${r ? '#' + r : ''} · ${(sc?.all || 'no readable content').slice(0, 140)}`);
      }
    }
    const dash = await findDashboard(ctx);
    if (dash) {
      if (!done.code) step('code', 'skipped', 'Emapta did not ask for a code');
      for (const p of ctx.pages()) if (p !== dash && !p.isClosed()) await p.close().catch(() => {});
      return { page: dash, sessionReused: false };
    }
    const idpHost = idp.isClosed() ? '' : hostOf(idp.url());
    if (!isLoginHost(idpHost)) {
      // Credentials are only ever typed into a known Emapta sign-in address. A popup that settles
      // anywhere else stops the run before anything is typed.
      if (idpHost && idpHost !== HCM_HOST && idp !== page) {
        strayFor ||= Date.now();
        if (Date.now() - strayFor > 10000) {
          await shot('error', idp);
          throw Object.assign(
            new Error(`The login page opened on ${idpHost}, which is not a known Emapta sign-in address, so nothing was typed. If this address is genuinely Emapta's, add it to loginHosts in data/site.json.`),
            { fatal: true },
          );
        }
      } else strayFor = 0;
      await sleep(500);
      continue;
    }
    strayFor = 0;
    const s = await readScreen(idp).catch(() => null);
    if (!s || (!s.fields.length && !s.buttons.length) || rx.loading.test(s.all)) {
      await sleep(400);
      continue;
    }

    const pw = s.fields.find((f) => f.type === 'password');
    const textFields = s.fields.filter((f) => f.type !== 'password');
    // Emapta may remember the account and open straight on the code screen (#/validate-otp),
    // so this does not depend on the username step having run.
    const isCodeScreen = !pw && s.fields.length > 0 && (rx.codeRoute.test(route(s.url)) || rx.codeScreen.test(s.all));

    if (pw && !done.password) {
      if (!done.username && textFields[0] && !(await typeInto(idp, textFields[0], config.emapta.username))) {
        await onTypeFailure('username');
        continue;
      }
      if (!done.username) {
        done.username = true;
        step('username', 'done');
      }
      step('password', 'active');
      if (!(await typeInto(idp, pw, config.emapta.password))) {
        await onTypeFailure('password');
        continue;
      }
      await tickTrustDevice(idp, s);
      await shot('password', idp);
      await pressPrimary(idp, s);
      done.password = true;
      passwordSentThisRun = true;
      step('password', 'done');
      phase = 'password-submitted';
      phaseSince = Date.now();
      await sleep(500);
      continue;
    } else if (isCodeScreen && !done.code && !passwordSentThisRun) {
      // Emapta reopened a verification an earlier run started; it will not mail a code for it.
      await restartSignIn('Emapta reopened an unfinished verification from an earlier attempt; clearing it');
    }
    if (isCodeScreen && !done.code) {
      if (!done.username) {
        done.username = true;
        step('username', 'skipped', 'Emapta remembered the account');
      }
      if (!done.password) {
        done.password = true;
        step('password', 'skipped', 'Emapta remembered the account');
      }
      step('code', 'active', 'Waiting for the code email');
      await shot('code', idp);
      const code = await getCode();
      const fresh = await readScreen(idp);
      const target = fresh.fields.find((f) => f.type !== 'password') || fresh.fields[0];
      if (fresh.fields.filter((f) => f.type !== 'password').length > 1) {
        // Separate boxes per digit: type into the first and let Flutter advance focus.
        await focusField(idp, target, 1);
        await sleep(300);
        await idp.keyboard.type(code, { delay: 90 });
      } else {
        if (!(await typeInto(idp, target, code))) throw blame(new Error('Could not type the 2FA code into Emapta'), 'code-submitted');
      }
      await tickTrustDevice(idp, fresh);
      await sleep(600);
      const after = await readScreen(idp).catch(() => fresh);
      await pressPrimary(idp, after);
      done.code = true;
      step('code', 'done', `Entered ${code.slice(0, 2)}${'•'.repeat(Math.max(0, code.length - 2))}`);
      phase = 'code-submitted';
      phaseSince = Date.now();
    } else if (!done.username && textFields.length && !isCodeScreen) {
      if (!(await typeInto(idp, textFields[0], config.emapta.username))) {
        await onTypeFailure('username');
        continue;
      }
      await shot('username', idp);
      await pressPrimary(idp, s);
      done.username = true;
      step('username', 'done');
      phase = 'username-submitted';
      phaseSince = Date.now();
    } else {
      const err = s.texts.concat(s.fields.map((f) => f.label)).find((t) => rx.loginError.test(t));
      if (err && Date.now() - phaseSince > 3000) {
        await shot('error', idp);
        throw blame(new Error(`Emapta says: ${err}`), phase);
      }
      if (Date.now() - phaseSince > 25000) {
        await shot('error', idp);
        const where = { 'username-submitted': 'username', 'password-submitted': 'password', 'code-submitted': '2FA code' }[phase] || phase;
        throw blame(new Error(`Emapta did not accept the ${where}; it stayed on the same screen. Check the error frame for its message.`), phase);
      }
    }
    await sleep(500);
  }
  throw new Error(`Login did not finish within ${Math.round(config.emapta.loginTimeoutMs / 1000)}s`);
}
