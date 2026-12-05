// Where the robot's browser traffic leaves from: the proxy settings (BROWSER_PROXY, Tor), the exit
// check each run makes before opening MyEmapta, and the panel's Network test. The last result is
// kept in memory and shown under Connections.
import { chromium } from 'playwright';
import { config } from './config.js';

// Answers {"IsTor":true|false,"IP":"…"} for whoever asks: says which address sites see.
export const EXIT_CHECK_URL = 'https://check.torproject.org/api/ip';
// The exit's country, for the panel's Test only (runs don't wait on it). Best effort: it may
// refuse Tor exits or rate-limit, and then the country is just left out.
const GEO_URL = 'https://ipinfo.io/json';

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

const viaOf = (network) => (network.error ? 'invalid' : !network.proxy ? 'direct' : network.torExitCountries.length ? 'tor' : 'proxy');

let last = { ok: null, checkedAt: null, via: null, ip: null, isTor: null, country: null, error: null, source: null };
let checking = false;

/** The last exit seen, for the panel. */
export function exitStatus() {
  return { ...last, checking };
}

/** Keep a result: ok when traffic left the way the settings say it should. */
function record(network, source, { ip = null, isTor = null, country = null, error = null }) {
  const allowed = network.torExitCountries;
  let problem = error;
  if (!problem && viaOf(network) === 'tor' && country && !allowed.includes(country.toLowerCase())) {
    problem = `Exit ${ip} is in ${country.toUpperCase()} (per ipinfo.io), outside ${allowed.join(', ').toUpperCase()}`;
  }
  last = { ok: !problem, checkedAt: new Date().toISOString(), via: viaOf(network), ip, isTor, country: country ? country.toUpperCase() : null, error: problem, source };
  return last;
}

/** A browser error in a few words: "page.goto: net::ERR_X at https://…" → "ERR_X". */
const brief = (e) => e.message.split('\n')[0].replace(/^page\.goto:\s*/, '').replace(/^net::/, '').replace(/\s+at\s+https?:\/\/\S+$/, '');

/** Read a JSON answer from `url` in `page` (through whatever network the browser uses). */
async function readJson(page, url, timeout) {
  const res = await page.goto(url, { waitUntil: 'domcontentloaded', timeout });
  return JSON.parse(await res.text());
}

/** The exit's two-letter country code from ipinfo.io, or null (refused, slow or garbled). */
async function lookupCountry(page, timeout) {
  const geo = await readJson(page, GEO_URL, timeout).catch(() => null);
  return typeof geo?.country === 'string' && /^[A-Z]{2}$/i.test(geo.country) ? geo.country.toUpperCase() : null;
}

/** "HK" → "Hong Kong" (the code itself if the name is unknown). */
export function countryName(code) {
  try {
    return new Intl.DisplayNames(['en'], { type: 'region', style: 'short' }).of(code) || code;
  } catch {
    return code;
  }
}

/**
 * Where this run's traffic left from, for its notification: "From 203.0.113.7 (Hong Kong) via Tor".
 * Only an exit seen by this run's own check (since `sinceIso`); null with no proxy, or when the
 * check never got an answer (the failure message says so itself).
 */
export function exitLine(sinceIso, x = last) {
  if (!x || x.source !== 'run' || !x.ip || !x.checkedAt || x.checkedAt < sinceIso) return null;
  const via = x.via === 'tor' ? 'via Tor' : x.isTor ? 'via proxy (Tor)' : 'via proxy';
  const flag = x.error && x.country ? ' · outside the allowed countries by ipinfo.io\'s map' : '';
  return `From ${x.ip}${x.country ? ` (${countryName(x.country)})` : ''} ${via}${flag}`;
}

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
      body = await readJson(page, EXIT_CHECK_URL, 45000);
    } catch (e) {
      const err = new Error(`${what} is not reachable or not working (${brief(e)}); MyEmapta was not opened`);
      record(network, 'run', { error: err.message });
      throw Object.assign(err, { retryable: true, step: 'open' });
    }
    const ip = typeof body?.IP === 'string' ? body.IP : 'unknown address';
    const isTor = body?.IsTor === true;
    if (tor && !isTor) {
      const err = new Error(`Traffic is leaving from ${ip}, which is not a Tor exit; MyEmapta was not opened`);
      record(network, 'run', { ip, isTor, error: err.message });
      throw Object.assign(err, { retryable: true, step: 'open' });
    }
    // The exit's country, for the log and the notification. A few seconds at most, and never a
    // reason to stop: Tor already keeps exits to TOR_EXIT_COUNTRIES, and ipinfo.io's map of an
    // address can differ from Tor's (then the panel flags it).
    const country = await lookupCountry(page, 8000);
    const seen = record(network, 'run', { ip, isTor, country });
    const place = country ? ` · ${countryName(country)}` : '';
    const where = tor ? `Tor exit ${ip}${place} (allowed: ${network.torExitCountries.map((c) => c.toUpperCase()).join(', ')})` : `proxy ${network.proxy.server}, exit ${ip}${place}${isTor ? ' (Tor)' : ''}`;
    note(`Network: ${where}`);
    if (seen.error) note(`Network: ${seen.error}; continuing, since Tor itself only uses the allowed countries`);
    return { ip, isTor, country };
  } finally {
    await page.close().catch(() => {});
  }
}

/**
 * The panel's Network test: a throwaway Chromium (blank profile, never the signed-in session) on
 * the same network as the runs asks which address it leaves from, whether that is Tor, and in
 * which country. Works with no proxy too (then it shows the host's own address). Never throws.
 * @param {{ launch?: Function, network?: object }} [opts]  for tests
 */
export async function probeExit({ launch = (o) => chromium.launch(o), network = config.network } = {}) {
  if (checking) return null;
  checking = true;
  let browser = null;
  try {
    let net;
    try {
      net = networkLaunchOptions(network);
    } catch (e) {
      return record(network, 'test', { error: e.message });
    }
    browser = await launch({
      channel: 'chromium',
      headless: true,
      args: ['--disable-dev-shm-usage', '--disable-crash-reporter', '--disable-breakpad', ...net.args],
      ...(net.proxy ? { proxy: net.proxy } : {}),
      timeout: 45000,
    });
    const page = await browser.newPage();
    let body;
    try {
      body = await readJson(page, EXIT_CHECK_URL, 45000);
    } catch (e) {
      const what = viaOf(network) === 'tor' ? 'Tor' : viaOf(network) === 'proxy' ? 'The proxy' : 'The internet';
      return record(network, 'test', { error: `${what} is not reachable (${brief(e)})` });
    }
    const ip = typeof body?.IP === 'string' ? body.IP : null;
    const isTor = body?.IsTor === true;
    if (viaOf(network) === 'tor' && !isTor) return record(network, 'test', { ip, isTor, error: `Leaving from ${ip}, which is not a Tor exit` });
    const country = await lookupCountry(page, 15000);
    return record(network, 'test', { ip, isTor, country });
  } catch (e) {
    return record(network, 'test', { error: brief(e) });
  } finally {
    await browser?.close().catch(() => {});
    checking = false;
  }
}
