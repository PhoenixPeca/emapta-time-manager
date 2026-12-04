import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Every schedule in this tool runs on Philippine time, whatever the host's own clock zone is.
// The schedulers pass this zone explicitly; the process zone is pinned too, so any date the
// code formats without naming a zone (logs, messages) is also Manila time. Manila has no DST.
export const TIMEZONE = 'Asia/Manila';
process.env.TZ = TIMEZONE;

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DATA_DIR = path.join(ROOT, 'data');
export const SHOTS_DIR = path.join(DATA_DIR, 'shots');
export const PROFILE_DIR = path.join(DATA_DIR, 'browser-profile');
export const RUNS_FILE = path.join(DATA_DIR, 'runs.json');
export const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');

fs.mkdirSync(SHOTS_DIR, { recursive: true });

const env = process.env;
const bool = (v, d) => (v == null || v === '' ? d : /^(1|true|yes|on)$/i.test(v));
const int = (v, d) => (v == null || v === '' || Number.isNaN(Number(v)) ? d : Number(v));

/**
 * The proxy the robot's browser goes through, from BROWSER_PROXY ("socks5://tor:9050",
 * "http://user:pass@host:8080"). Empty: null (direct). Throws on a value Chromium can't use.
 */
export function proxyFromEnv(value) {
  const raw = (value || '').trim();
  if (!raw) return null;
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`BROWSER_PROXY "${raw.replace(/\/\/[^@/]*@/, '//•••@')}" is not a proxy address like socks5://tor:9050`);
  }
  const scheme = url.protocol.replace(/:$/, '');
  if (!['http', 'https', 'socks5'].includes(scheme)) throw new Error(`BROWSER_PROXY must start with socks5://, http:// or https:// (not ${scheme}://)`);
  if (!url.hostname || !url.port) throw new Error('BROWSER_PROXY needs a host and a port, like socks5://tor:9050');
  const username = decodeURIComponent(url.username);
  const password = decodeURIComponent(url.password);
  // Chromium can't sign in to a SOCKS proxy; it would silently fail on every request.
  if (scheme === 'socks5' && (username || password)) throw new Error('BROWSER_PROXY: Chromium cannot sign in to a SOCKS proxy; remove the username and password, or use an http:// proxy');
  const server = `${scheme}://${url.host}`;
  return { server, ...(username ? { username } : {}), ...(password ? { password } : {}) };
}

/** TOR_EXIT_COUNTRIES ("ph,sg,hk") as two-letter codes. Throws on anything else. */
export function countriesFromEnv(value) {
  const list = (value || '').split(/[\s,]+/).map((c) => c.trim().toLowerCase()).filter(Boolean);
  const bad = list.find((c) => !/^[a-z]{2}$/.test(c));
  if (bad) throw new Error(`TOR_EXIT_COUNTRIES: "${bad}" is not a two-letter country code (e.g. ph,sg,hk)`);
  return [...new Set(list)];
}

// A bad network setting must not take the panel down: it is kept here and every run refuses to
// start until it is fixed (never falling back to a direct connection).
const network = { proxy: null, torExitCountries: [], error: '' };
try {
  network.proxy = proxyFromEnv(env.BROWSER_PROXY);
  network.torExitCountries = countriesFromEnv(env.TOR_EXIT_COUNTRIES);
  if (network.torExitCountries.length && !network.proxy) {
    throw new Error('TOR_EXIT_COUNTRIES is set but BROWSER_PROXY is not, so the browser would connect directly; set BROWSER_PROXY=socks5://tor:9050');
  }
} catch (e) {
  network.error = e.message;
}

export const config = {
  port: int(env.PORT, 4317),
  // Link opened from reminder notifications.
  panelUrl: env.PANEL_URL || `http://localhost:${env.PANEL_PORT || 4317}/#calendar`,
  host: env.HOST || '127.0.0.1',
  // Optional: puts the panel behind a sign-in page (src/panel-auth.js).
  panelPassword: env.PANEL_PASSWORD || '',
  // Behind a reverse proxy (HTTPS), how many proxy hops to trust for the client address and
  // protocol: usually 1. Leave unset when the app is reached directly, or the headers are spoofable.
  trustProxy: /^\d+$/.test(env.TRUST_PROXY || '') ? Number(env.TRUST_PROXY) : 0,
  emapta: {
    url: env.EMAPTA_URL || 'https://hcm.my.emapta.com/#/dashboard',
    username: env.EMAPTA_USERNAME || '',
    password: env.EMAPTA_PASSWORD || '',
    loginTimeoutMs: int(env.LOGIN_TIMEOUT_SEC, 240) * 1000,
    // Extra pause after the dashboard is ready, for images to paint.
    settleMs: int(env.DASHBOARD_SETTLE_MS, 800),
  },
  imap: {
    host: env.IMAP_HOST || '',
    port: int(env.IMAP_PORT, 993),
    secure: bool(env.IMAP_SECURE, true),
    user: env.IMAP_USER || '',
    pass: env.IMAP_PASS || '',
    mailbox: env.IMAP_MAILBOX || 'INBOX',
    // Case-insensitive text that must appear in the sender or subject of the code email.
    match: env.CODE_EMAIL_MATCH || 'emapta',
    // Optional override; first capture group is the code.
    codeRegex: env.CODE_REGEX || '',
    timeoutMs: int(env.CODE_TIMEOUT_SEC, 180) * 1000,
    pollMs: int(env.CODE_POLL_MS, 1500),
    // Ask Emapta to resend the code when nothing has arrived for this long.
    resendAfterMs: int(env.CODE_RESEND_SEC, 65) * 1000,
    rejectUnauthorized: bool(env.IMAP_TLS_VERIFY, true),
  },
  pushover: {
    token: env.PUSHOVER_TOKEN || '',
    user: env.PUSHOVER_USER || '',
    device: env.PUSHOVER_DEVICE || '',
    // Priority for failure alerts: 1 = high (bypasses quiet hours), 2 = emergency (repeats until acknowledged).
    alertPriority: Math.min(2, Math.max(1, int(env.PUSHOVER_ALERT_PRIORITY, 1))),
    // Weekly calendar reminders: 2 = emergency (repeats until acknowledged).
    reminderPriority: Math.min(2, Math.max(0, int(env.PUSHOVER_REMINDER_PRIORITY, 2))),
  },
  headless: bool(env.HEADLESS, true),
  // Browser clock; matches an office PC in Manila unless overridden.
  timezone: env.BROWSER_TIMEZONE || TIMEZONE,
  // Where the browser's traffic goes (src/emapta.js, src/health.js). See .env.example.
  network,
};

/** Which secrets are present, never their values. */
export function configStatus() {
  const mask = (s) => (s ? s.replace(/^(.{2}).*(@.*)?$/, (_, a, b) => `${a}•••${b || ''}`) : '');
  return {
    emapta: { ready: Boolean(config.emapta.username && config.emapta.password), username: mask(config.emapta.username) },
    imap: { ready: Boolean(config.imap.host && config.imap.user && config.imap.pass), host: config.imap.host, user: mask(config.imap.user) },
    pushover: { ready: Boolean(config.pushover.token && config.pushover.user) },
    network: {
      via: config.network.error ? 'invalid' : !config.network.proxy ? 'direct' : config.network.torExitCountries.length ? 'tor' : 'proxy',
      proxy: config.network.proxy?.server || '',
      exitCountries: config.network.torExitCountries,
      error: config.network.error,
    },
  };
}

const DEFAULT_SETTINGS = {
  schedule: { enabled: false, cron: '0 9 * * 1-5', timezone: TIMEZONE },
};

export function loadSettings() {
  try {
    const saved = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
    // The zone is fixed: an older settings file that chose another zone (or none) is ignored.
    return { ...DEFAULT_SETTINGS, ...saved, schedule: { ...DEFAULT_SETTINGS.schedule, ...saved.schedule, timezone: TIMEZONE } };
  } catch {
    return structuredClone(DEFAULT_SETTINGS);
  }
}

/** Write a JSON file atomically (a crash mid-write never leaves half a file). */
export function writeJsonAtomic(file, data) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file);
}

export function saveSettings(settings) {
  writeJsonAtomic(SETTINGS_FILE, settings);
}
