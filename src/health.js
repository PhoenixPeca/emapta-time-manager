// Is the app able to do its job, not just serve the panel?
//
// - Chrome: every 30 minutes a throwaway headless Chromium (same build and mode the runs use, but
//   a blank profile, so it never touches the signed-in session) starts, runs JavaScript, paints
//   a canvas and reads the pixels back, then opens the MyEmapta address. Two failures in a row
//   make /healthz unhealthy, which the container health check turns into a restart.
//   MyEmapta being unreachable is reported and alerted, but never restarts anything: a restart
//   can't fix someone else's site.
// - Disk: free space where the data lives. Low space is alerted (a restart can't fix it either).
// - Upkeep: Chromium's caches, crash dumps and temp folders are kept from growing without bound.
//
// Checks never run while a run is in progress or within 20 minutes of a clock action.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { config, DATA_DIR, PROFILE_DIR } from './config.js';
import { exitStatus, networkLaunchOptions } from './network.js';
import { sendPushover } from './pushover.js';

export const PROBE_EVERY_MS = 30 * 60 * 1000;
const PROBE_TIMEOUT_MS = 90 * 1000;
export const UNHEALTHY_AFTER = 2; // consecutive Chrome failures
const LOW_DISK_MB = 500;
// Chromium's caches are cleared when they pass this size (they refill from the site as needed).
const CACHE_LIMIT_MB = 150;
// Profile folders that are only caches or crash reports. Never cookies, storage or the session.
const CACHE_DIRS = ['Cache', 'Code Cache', 'GPUCache', 'DawnGraphiteCache', 'DawnWebGPUCache', 'GraphiteDawnCache', 'ShaderCache', 'GrShaderCache', 'Crashpad', 'Crash Reports'];

const state = {
  browser: { ok: null, checkedAt: null, ms: null, version: null, error: null, failures: 0 },
  site: { ok: null, status: null, error: null },
  disk: { freeMB: null, totalMB: null, checkedAt: null },
  alerted: { browser: false, site: false, diskAt: 0 },
  running: false,
};

const withTimeout = (promise, ms, what) =>
  Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error(`${what} took longer than ${ms / 1000} s`)), ms).unref())]);

/** One Chrome check. Resolves with the result; never throws. */
export async function probeBrowser({ siteUrl = config.emapta.url } = {}) {
  const started = Date.now();
  const out = { ok: false, version: null, error: null, site: null };
  let browser = null;
  const work = (async () => {
    // Same network as the runs (BROWSER_PROXY), so the site check never reaches MyEmapta directly.
    // A bad network setting is not Chrome's fault (and a restart can't fix it): Chrome is still
    // tested offline below, and the site check is skipped rather than made without the proxy.
    let net = { args: [] };
    let netError = null;
    try {
      net = networkLaunchOptions();
    } catch (e) {
      netError = e.message;
    }
    browser = await chromium.launch({
      channel: 'chromium',
      headless: true,
      args: ['--disable-dev-shm-usage', '--disable-crash-reporter', '--disable-breakpad', ...net.args],
      ...(net.proxy ? { proxy: net.proxy } : {}),
      timeout: 45000,
    });
    out.version = browser.version();
    const page = await browser.newPage();
    await page.setContent(
      '<canvas id="c" width="40" height="20"></canvas><script>const x=document.getElementById("c").getContext("2d");x.fillStyle="#e89a2c";x.fillRect(0,0,40,20);window.px=[...x.getImageData(5,5,1,1).data].join(",")</script>',
      { timeout: 15000 },
    );
    const px = await page.evaluate(() => window.px);
    if (px !== '232,154,44,255') throw new Error(`Chrome drew a test page wrongly (${px})`);
    out.ok = true;
    if (siteUrl && netError) {
      out.site = { ok: false, status: null, error: netError };
    } else if (siteUrl) {
      try {
        const res = await page.goto(siteUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
        out.site = { ok: Boolean(res) && res.status() < 500, status: res?.status() ?? null, error: null };
      } catch (e) {
        out.site = { ok: false, status: null, error: e.message.split('\n')[0] };
      }
    }
  })();
  try {
    await withTimeout(work, PROBE_TIMEOUT_MS, 'The Chrome check');
  } catch (e) {
    out.ok = false;
    out.error = e.message.split('\n')[0];
  } finally {
    await withTimeout(browser?.close() ?? Promise.resolve(), 15000, 'Closing Chrome').catch(() => {});
  }
  out.ms = Date.now() - started;
  return out;
}

async function alert(title, message, priority = config.pushover.alertPriority) {
  console.warn(`${title}: ${message}`);
  if (config.pushover.token && config.pushover.user) await sendPushover({ title, message, priority }).catch((e) => console.error(`Could not send alert: ${e.message}`));
}

/** Run the Chrome check now and record it. `isBusy` is asked first; returns null if skipped. */
export async function checkBrowser({ isBusy = () => false, force = false } = {}) {
  if (state.running || (!force && isBusy())) return null;
  state.running = true;
  try {
    const r = await probeBrowser();
    const b = state.browser;
    Object.assign(b, { ok: r.ok, checkedAt: new Date().toISOString(), ms: r.ms, version: r.version || b.version, error: r.error, failures: r.ok ? 0 : b.failures + 1 });
    if (r.ok) {
      if (state.alerted.browser) await alert('Emapta Time Manager · Chrome working again', `Chrome ${r.version} started and rendered normally.`, 0);
      state.alerted.browser = false;
    } else {
      console.error(`Chrome check failed (${b.failures} in a row): ${r.error}`);
      if (b.failures >= UNHEALTHY_AFTER && !state.alerted.browser) {
        state.alerted.browser = true;
        await alert('Emapta Time Manager · Chrome is not working', `Chrome failed to start or render ${b.failures} times in a row: ${r.error}. Clock-ins and clock-outs will fail until this is fixed. The container restarts itself to try to recover.`);
      }
    }
    if (r.site) {
      Object.assign(state.site, r.site);
      if (!r.site.ok && !state.alerted.site) {
        state.alerted.site = true;
        await alert('Emapta Time Manager · MyEmapta unreachable', `Chrome works, but ${config.emapta.url} did not load (${r.site.error || `HTTP ${r.site.status}`}). Scheduled clock actions will fail while this lasts.`, 0);
      } else if (r.site.ok) state.alerted.site = false;
    }
    return { ...r };
  } finally {
    state.running = false;
  }
}

/** Free and total space where the data lives. */
export function checkDisk() {
  try {
    const s = fs.statfsSync(DATA_DIR);
    state.disk = { freeMB: Math.round((s.bavail * s.bsize) / 1048576), totalMB: Math.round((s.blocks * s.bsize) / 1048576), checkedAt: new Date().toISOString() };
    if (state.disk.freeMB < LOW_DISK_MB && Date.now() - state.alerted.diskAt > 24 * 3600 * 1000) {
      state.alerted.diskAt = Date.now();
      alert('Emapta Time Manager · Disk almost full', `Only ${state.disk.freeMB} MB free on the disk that holds the app's data. Chrome and the run history need space; free some up on the host (docker system prune removes old images).`);
    }
  } catch (e) {
    state.disk = { ...state.disk, error: e.message, checkedAt: new Date().toISOString() };
  }
  return state.disk;
}

function sizeOf(p) {
  let total = 0;
  let st;
  try {
    st = fs.lstatSync(p);
  } catch {
    return 0;
  }
  if (!st.isDirectory()) return st.size;
  for (const name of fs.readdirSync(p)) total += sizeOf(path.join(p, name));
  return total;
}

/**
 * Keep Chromium from filling the disk: clear its caches once they pass CACHE_LIMIT_MB, remove
 * crash dumps, and delete Playwright/Chromium temp folders a crashed browser left behind.
 * Only when no run is using the browser. Returns MB freed.
 */
export function pruneBrowserFiles({ isRunning, profileDir = PROFILE_DIR, limitMB = CACHE_LIMIT_MB, tmpDir = os.tmpdir() }) {
  if (isRunning()) return 0;
  let freed = 0;
  // Only folders named in CACHE_DIRS: the signed-in session (Cookies, Local Storage, IndexedDB,
  // Session Storage, Preferences) is never touched, so cleanup never forces a new 2FA sign-in.
  const caches = [];
  for (const base of [profileDir, path.join(profileDir, 'Default')]) for (const d of CACHE_DIRS) caches.push(path.join(base, d));
  const cacheBytes = caches.reduce((n, d) => n + sizeOf(d), 0);
  const crash = caches.filter((d) => /Crash/.test(d));
  for (const d of cacheBytes > limitMB * 1048576 ? caches : crash) {
    const n = sizeOf(d);
    if (!n) continue;
    fs.rmSync(d, { recursive: true, force: true });
    freed += n;
  }
  // Temp folders from browsers that never closed cleanly (older than a day, so never a live one).
  const tmp = tmpDir;
  let names = [];
  try {
    names = fs.readdirSync(tmp);
  } catch {
    /* none */
  }
  for (const name of names) {
    if (!/^(playwright[-_]|\.org\.chromium\.Chromium\.)/.test(name)) continue;
    const p = path.join(tmp, name);
    try {
      if (Date.now() - fs.lstatSync(p).mtimeMs < 24 * 3600 * 1000) continue;
      const n = sizeOf(p);
      fs.rmSync(p, { recursive: true, force: true });
      freed += n;
    } catch {
      /* in use or gone */
    }
  }
  const mb = Math.round(freed / 1048576);
  if (mb) console.log(`Browser upkeep: freed ${mb} MB of caches and leftovers`);
  return mb;
}

/** For /healthz and the panel. */
export function healthStatus() {
  const b = state.browser;
  return {
    browserOk: b.failures < UNHEALTHY_AFTER,
    browser: { ...b, checking: state.running },
    site: { ...state.site },
    disk: { ...state.disk, low: state.disk.freeMB != null && state.disk.freeMB < LOW_DISK_MB },
    // Where the browser's traffic last left from (each run's exit check, or the panel's Test).
    network: exitStatus(),
  };
}

let timer = null;
/**
 * Start the checks: Chrome 1 minute after start and then every 30 minutes, disk every 10 minutes.
 * @param {{isBusy: () => boolean}} opts  true while a run or a clock action is near
 */
export function startHealthChecks({ isBusy }) {
  clearInterval(timer);
  checkDisk();
  const startedAt = Date.now();
  let lastDisk = Date.now();
  timer = setInterval(() => {
    const last = Date.parse(state.browser.checkedAt || 0) || 0;
    const due = last ? Date.now() - last >= (state.browser.ok === false ? 5 * 60 * 1000 : PROBE_EVERY_MS) : Date.now() - startedAt >= 60 * 1000;
    if (due) checkBrowser({ isBusy }).catch((e) => console.error(`Chrome check: ${e.message}`));
    if (Date.now() - lastDisk >= 10 * 60 * 1000) {
      lastDisk = Date.now();
      checkDisk();
    }
  }, 30 * 1000);
  timer.unref?.();
}

export const stopHealthChecks = () => clearInterval(timer);
