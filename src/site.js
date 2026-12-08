// Everything the robot assumes about MyEmapta's pages, in one place.
//
// The robot never uses CSS classes, element ids, colours or layout: it reads the page's
// accessibility layer (roles such as "button" and the names a screen reader would announce) and
// matches those names against the patterns below. Restyling, renaming classes or ids, or moving
// things around does not affect it. What can still break it is new *wording* or new addresses.
//
// Patterns are case-insensitive regular expressions, tried in order (the first is preferred).
// To adapt to a change without touching code, put a data/site.json next to the run history:
//   { "text": { "loginButton": ["sign in with emapta"] }, "loginHosts": ["login.emapta.com"] }
// Entries in site.json are tried first; the built-in ones stay as fallbacks. A pattern that is
// not a valid regular expression is ignored with a warning. `node src/cli.js site` prints the
// profile in use and any problems with the file.
import fs from 'node:fs';
import path from 'node:path';
import { config, DATA_DIR } from './config.js';

export const SITE_FILE = process.env.SITE_PROFILE || path.join(DATA_DIR, 'site.json');

const DEFAULTS = {
  // Where the login popup may be. Credentials are typed only into a page on one of these hosts
  // ("*.example.com" means any subdomain), so a sign-in page that moves within emapta.com keeps
  // working while a redirect anywhere else stops the run before anything is typed.
  loginHosts: ['identity.platform.emapta.com', '*.emapta.com'],
  // Emapta's API (holiday lists; cleared when a half-finished sign-in has to start over).
  apiOrigin: 'https://api.platform.emapta.com',
  routes: {
    // HCM routes that are not the logged-in dashboard.
    notDashboard: ['^/?(intro|callback|login)\\b'],
    holidays: '#/knowledge-center/holidays',
  },
  api: {
    // Request whose headers are reused to fetch holiday lists, and the list address itself.
    holidayCountryList: '/holiday/country-list/',
    holidayCountries: '/holiday/country/[^/?]+$',
    holidayListPath: '/time-and-attendance/ta/v1/holiday/country-list/',
  },
  text: {
    // Asks the framework to build its accessibility layer (Flutter builds it only on request).
    a11ySwitch: ['^enable accessibility$'],
    loginButton: ['log\\s*in via emapta', '^(log|sign)\\s*in\\b(?!.*(google|microsoft|apple|passkey))'],
    primaryButton: ['^(continue|next|log\\s*in|sign\\s*in|verify|submit|confirm|proceed)\\b'],
    notPrimaryButton: ['privacy|terms|forgot|resend|back|help|support|cancel|passkey|another'],
    passwordField: ['^password$', '\\bpassword\\b(?!.*(forgot|reset))'],
    codeScreen: ['\\b(code|verif|otp|one[- ]time|2fa|two[- ]factor|authenticat)'],
    codeRoute: ['otp|verif'],
    loginError: ['invalid|incorrect|wrong|expired|locked|too many|try again|not match|failed'],
    loading: ['please wait|loading'],
    trustDevice: ["remember|trust|don'?t ask|keep me"],
    // A sign-in or verification screen must never be delivered as "the dashboard".
    signInScreen: ['verify your identity|verification code|log in to get started|log in via emapta'],
    // Text that shows the dashboard is there, and that its data has loaded.
    dashboardMarkers: ['\\b(attendance|my shift|clock-?(in|out))\\b'],
    dashboardLoaded: ['\\battendance\\b\\s+(?!--)\\S'],
    loadFailed: ['some data failed to load|unable to fetch data|please reload the page|something went wrong'],
    // The My Shift card: its title (optional: the smallest block showing both times is used if
    // the title changes) and its clock-in / clock-out times ("IN: 7:31 AM", "OUT: --").
    shiftCard: ['^my shift\\b'],
    shiftIn: ['\\bIN\\s*:\\s*(\\d{1,2}:\\d{2}\\s*[AP]M|--)'],
    shiftOut: ['\\bOUT\\s*:\\s*(\\d{1,2}:\\d{2}\\s*[AP]M|--)'],
    // Inside the clock-in and clock-out windows the card drops its IN/OUT row and shows only a
    // prompt ("It's time to start your shift") and a large button. After clock-out it may say this.
    shiftCompleted: ['\\bshift completed\\b'],
    // The card's buttons. Kept strict on purpose: these are the only buttons the robot presses on
    // the dashboard, and exactly one must match before it presses.
    clockInButton: ['clock[\\s-]?in\\b'],
    clockOutButton: ['clock[\\s-]?out\\b'],
    // Emapta's "saving" dialog (wait it out) and the words of a confirmation button.
    progressDialog: ['clocking\\s*(in|out)|please do not reload|do not (exit|close)|processing|saving|please wait'],
    confirmButton: ['^(yes|confirm|proceed|continue|ok|submit)\\b'],
    dialogAboutShift: ['shift|clock|time'],
    // On a holiday My Shift says so ("My Shift Holiday Feast of the Immaculate Conception…"), and
    // pressing Clock-in brings up "Start a shift on a Holiday?" with Cancel and Clock In.
    holiday: ['\\bholiday\\b'],
    cancelButton: ['^(cancel|no|not now|go back)$'],
    // A notice that asks nothing: every button only closes it. After a press this is Emapta's
    // result screen ("Clock-out Successful ... Done"), which Flutter may announce only as "Alert".
    dismissButton: ['^(done|close|got it|dismiss)$'],
    successDialog: ['\\bsuccess(ful)?\\b|\\bshift completed\\b'],
  },
  // Hooks into the web framework's own markup. Used only where the accessibility layer can't
  // answer the question; every one has an engine-neutral fallback, so if Flutter renames them
  // the robot falls back rather than fails.
  engine: {
    // The app has started (otherwise: any readable control or text on the page).
    ready: ['flt-semantics-host', 'flutter-view', 'flt-glass-pane', 'flt-semantics-placeholder'],
    // The switch that turns on the accessibility layer (otherwise: the a11ySwitch text above).
    a11ySwitch: ['flt-semantics-placeholder'],
    // Hidden input Flutter types into (otherwise: whatever element has keyboard focus).
    editor: ['.flt-text-editing'],
    // The semantics node that receives a tap (otherwise: the field itself).
    tapTarget: ['flt-semantics'],
  },
};

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);

function validPattern(src, where, problems) {
  if (typeof src !== 'string' || !src) {
    problems.push(`${where}: not a text pattern`);
    return false;
  }
  try {
    new RegExp(src, 'i');
    return true;
  } catch (e) {
    problems.push(`${where}: ${e.message}`);
    return false;
  }
}

/** Overrides go first, defaults stay as fallbacks. Strings replace. Unknown keys are reported. */
function merge(base, over, where, problems, patterns) {
  const out = structuredClone(base);
  for (const [k, v] of Object.entries(over || {})) {
    const at = where ? `${where}.${k}` : k;
    if (!(k in base)) {
      problems.push(`${at}: unknown setting (ignored)`);
      continue;
    }
    if (isObj(base[k])) {
      if (!isObj(v)) problems.push(`${at}: expected an object (ignored)`);
      else out[k] = merge(base[k], v, at, problems, patterns || k === 'text' || k === 'routes' || k === 'api');
    } else if (Array.isArray(base[k])) {
      const list = (Array.isArray(v) ? v : [v]).filter((s, i) => (patterns ? validPattern(s, `${at}[${i}]`, problems) : typeof s === 'string' && s));
      out[k] = [...new Set([...list, ...base[k]])];
    } else if (typeof v === 'string' && v) {
      out[k] = v;
    } else {
      problems.push(`${at}: expected text (ignored)`);
    }
  }
  return out;
}

function load() {
  const problems = [];
  let over = {};
  let source = 'built-in';
  try {
    over = JSON.parse(fs.readFileSync(SITE_FILE, 'utf8'));
    source = SITE_FILE;
    if (!isObj(over)) {
      problems.push('site.json must hold a JSON object (ignored)');
      over = {};
    }
  } catch (e) {
    if (e.code !== 'ENOENT') problems.push(`${SITE_FILE}: ${e.message} (ignored)`);
  }
  const profile = merge(DEFAULTS, over, '', problems, false);
  for (const p of problems) console.warn(`Site profile: ${p}`);
  return { profile, problems, source };
}

const loaded = load();
export const site = loaded.profile;
export const siteStatus = () => ({ source: loaded.source, problems: loaded.problems });

/** One case-insensitive RegExp matching any of a list of pattern sources. */
export const anyOf = (list) => new RegExp((Array.isArray(list) ? list : [list]).map((s) => `(?:${s})`).join('|'), 'i');

/** Compiled text patterns, by name: `rx.loginButton.test(name)`. */
export const rx = Object.fromEntries(Object.entries(site.text).map(([k, v]) => [k, anyOf(v)]));

/** Pick the item whose name matches the earliest pattern in the list (the preferred wording). */
export function preferred(items, list, nameOf = (i) => i.text) {
  for (const src of list) {
    const re = new RegExp(src, 'i');
    const hit = items.find((i) => re.test(nameOf(i) || ''));
    if (hit) return hit;
  }
  return null;
}

/** The text patterns, as sources, for passing into the page. */
export const pagePatterns = () => Object.fromEntries(Object.entries(site.text).map(([k, v]) => [k, anyOf(v).source]));

const hostOf = (url) => {
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
};

export const HCM_ORIGIN = new URL(config.emapta.url).origin;
export const HCM_HOST = hostOf(config.emapta.url);
export { hostOf };

/** Whether a host may show the login page (exact, or "*.domain" for any subdomain). */
export function isLoginHost(host) {
  if (!host || host === HCM_HOST) return false;
  return site.loginHosts.some((h) => (h.startsWith('*.') ? host.endsWith(h.slice(1)) : host === h));
}

/** Login origins known by exact name (for clearing stale sign-in data). */
export const knownLoginOrigins = () => site.loginHosts.filter((h) => !h.includes('*')).map((h) => `https://${h}`);

/** The route part of an HCM address ("#/dashboard?x" -> "/dashboard"). */
export const routeOf = (url) => (url.split('#')[1] || '').split('?')[0];
export const isDashboardRoute = (route) => Boolean(route) && !site.routes.notDashboard.some((s) => new RegExp(s, 'i').test(route));
