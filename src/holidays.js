// Holidays from MyEmapta's Knowledge Center (the same data as #/knowledge-center/holidays).
// Read-only: the logged-in page opens the holidays route, the robot reuses that page's own
// request headers to GET each holiday country's full list, and the result is cached on disk.
import fs from 'node:fs';
import path from 'node:path';
import { config, DATA_DIR, writeJsonAtomic } from './config.js';
import { HCM_ORIGIN, site } from './site.js';

const FILE = path.join(DATA_DIR, 'holidays.json');
// Addresses come from the site profile (site.js), so a moved route or API path is a data change.
const HOLIDAYS_ROUTE = `${HCM_ORIGIN}/${site.routes.holidays.replace(/^\/+/, '')}`;
const LIST_URL = `${site.apiOrigin}${site.api.holidayListPath}`;
const COUNTRY_LIST = new RegExp(site.api.holidayCountryList);
const COUNTRIES = new RegExp(site.api.holidayCountries);
// A manual refresh is refused this soon after the last fetch, so repeated clicks cannot hammer the site.
export const MANUAL_COOLDOWN_MS = 10 * 60 * 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const CODES = { Philippines: 'PH', Australia: 'AU' };

export function loadHolidays() {
  try {
    return JSON.parse(fs.readFileSync(FILE, 'utf8'));
  } catch {
    return { fetchedAt: null, countries: [], holidays: [] };
  }
}

// Every fetch attempt (manual or weekly, success or not) is recorded; the manual cooldown counts from it.
const ATTEMPT_FILE = path.join(DATA_DIR, 'holidays-attempt.json');
export function markFetchAttempt(at = new Date()) {
  fs.writeFileSync(ATTEMPT_FILE, JSON.stringify({ at: at.toISOString() }));
}
function lastFetchAttempt() {
  try {
    return JSON.parse(fs.readFileSync(ATTEMPT_FILE, 'utf8')).at || null;
  } catch {
    return null;
  }
}

/** Minutes until a manual refresh is allowed again (0 = allowed now). */
export function manualCooldownLeft(now = Date.now()) {
  const last = Math.max(Date.parse(loadHolidays().fetchedAt || 0) || 0, Date.parse(lastFetchAttempt() || 0) || 0);
  if (!last) return 0;
  return Math.max(0, Math.ceil((last + MANUAL_COOLDOWN_MS - now) / 60000));
}

const WEEKLY_FILE = path.join(DATA_DIR, 'holidays-weekly.json');
export const lastWeeklyAttempt = () => {
  try {
    return JSON.parse(fs.readFileSync(WEEKLY_FILE, 'utf8')).attemptedAt || null;
  } catch {
    return null;
  }
};
export const markWeeklyAttempt = (at = new Date()) => fs.writeFileSync(WEEKLY_FILE, JSON.stringify({ attemptedAt: at.toISOString() }));

/**
 * The weekly automatic fetch: Mondays from 12:00 to 12:59 (Asia/Manila), one attempt per week
 * whether it succeeds or not (a failure keeps last week's holidays; no retries).
 * @param {{date:string, minutes:number}} zoned  the current Manila date and minute-of-day
 * @param {string|null} attemptedAt  when the last weekly attempt started
 */
export function weeklyFetchDue(zoned, attemptedAt) {
  const weekday = new Date(`${zoned.date}T00:00:00Z`).getUTCDay();
  if (weekday !== 1 || zoned.minutes < 12 * 60 || zoned.minutes >= 13 * 60) return false;
  const noonToday = Date.parse(`${zoned.date}T12:00:00+08:00`);
  return !attemptedAt || Date.parse(attemptedAt) < noonToday;
}

/** Expand "date_time_start".."date_time_end" into one entry per day. */
function eachDay(start, end) {
  const out = [];
  const d = new Date(`${start}T00:00:00Z`);
  const last = new Date(`${(end || start).slice(0, 10)}T00:00:00Z`);
  for (let i = 0; d <= last && i < 31; i++) {
    out.push(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return out;
}

/**
 * Collect holidays using a logged-in HCM page. Navigates that page to the holidays route.
 * @param {import('playwright').Page} page
 */
// Headers the browser sets for itself: not passed to an in-page fetch (it would drop or refuse
// them, and a non-standard one could fail the API's CORS check).
const BROWSER_HEADERS = /^(sec-|user-agent$|referer$|origin$|accept-encoding$|accept-language$|connection$|cookie$|host$|content-length$)/i;

/**
 * GET from inside the logged-in page, so the request takes the browser's own network path
 * (BROWSER_PROXY / Tor), which Node's fetch would bypass. Same shape as the fetch result used below.
 */
async function pageGet(page, url, headers) {
  const keep = Object.fromEntries(Object.entries(headers).filter(([k]) => !BROWSER_HEADERS.test(k)));
  const r = await page
    .evaluate(
      async ({ url, headers }) => {
        const ctl = new AbortController();
        const t = setTimeout(() => ctl.abort(), 20000);
        try {
          const res = await fetch(url, { headers, signal: ctl.signal, credentials: 'omit' });
          return { ok: res.ok, status: res.status, body: res.ok ? await res.text() : null };
        } catch (e) {
          return { ok: false, status: e.name === 'AbortError' ? 'timeout' : 'network error' };
        } finally {
          clearTimeout(t);
        }
      },
      { url, headers: keep },
    )
    .catch(() => ({ ok: false, status: 'network error' }));
  return { ok: r.ok, status: r.status, json: async () => JSON.parse(r.body) };
}

export async function collectHolidays(page, note = () => {}) {
  let headers = null;
  let countries = null;
  const onRequest = (req) => {
    if (!headers && COUNTRY_LIST.test(req.url())) headers = req.headers();
  };
  const onResponse = async (res) => {
    if (COUNTRIES.test(res.url().split('?')[0])) {
      countries = (await res.json().catch(() => null))?.data?.items || null;
    }
  };
  page.on('request', onRequest);
  page.on('response', onResponse);
  try {
    await page.goto(HOLIDAYS_ROUTE, { waitUntil: 'domcontentloaded' });
    for (let i = 0; i < 50 && !(headers && countries); i++) await sleep(400);
  } finally {
    page.off('request', onRequest);
    page.off('response', onResponse);
  }
  if (!headers || !countries?.length) throw new Error('The holidays page did not load its data');

  const reuse = Object.fromEntries(Object.entries(headers).filter(([k]) => !/^(content-length|host|cookie)$/i.test(k)));
  const previous = loadHolidays();
  const holidays = [];
  const failed = [];
  for (const c of countries) {
    const code = CODES[c.holiday_country] || c.holiday_country.slice(0, 2).toUpperCase();
    // Emapta's API sometimes answers 5xx; ask once more after a short pause, never more.
    // Each request has a timeout so a hung connection cannot hold the run (and the lock) open.
    const url = `${LIST_URL}${c.country_id}?page=1&limit=200`;
    const get = () =>
      config.network.proxy
        ? pageGet(page, url, reuse)
        : fetch(url, { headers: reuse, signal: AbortSignal.timeout(20000) }).catch((e) => ({
            ok: false,
            status: e.name === 'TimeoutError' ? 'timeout' : 'network error',
          }));
    let res = await get();
    if (!res.ok && (typeof res.status !== 'number' || res.status >= 500)) {
      await sleep(2000);
      res = await get();
    }
    if (!res.ok) {
      // Keep that country's holidays from the last good fetch.
      failed.push(`${c.holiday_country} (HTTP ${res.status})`);
      holidays.push(...previous.holidays.filter((h) => h.country === code));
      continue;
    }
    const items = (await res.json())?.data?.items || [];
    for (const h of items) {
      if (h.is_active === false) continue;
      for (const date of eachDay(h.date_time_start, h.date_time_end)) {
        holidays.push({ date, name: h.holiday_name, type: h.holiday_type, country: code });
      }
    }
  }
  holidays.sort((a, b) => a.date.localeCompare(b.date) || a.country.localeCompare(b.country));
  const data = {
    fetchedAt: new Date().toISOString(),
    countries: countries.map((c) => ({ code: CODES[c.holiday_country] || c.holiday_country.slice(0, 2).toUpperCase(), name: c.holiday_country, kind: c.country_type })),
    years: [...new Set(holidays.map((h) => h.date.slice(0, 4)))],
    holidays,
  };
  if (failed.length === countries.length) throw new Error(`Holiday lists failed to load: ${failed.join(', ')}`);
  if (failed.length) data.partial = failed;
  writeJsonAtomic(FILE, data);
  note(`Holidays updated: ${data.countries.map((c) => `${c.code} ${holidays.filter((h) => h.country === c.code).length}`).join(', ')}${failed.length ? ` (kept previous list for ${failed.join(', ')})` : ''}`);
  return data;
}
