// Panel sign-in (only when PANEL_PASSWORD is set): a sign-in page, then a session cookie.
//
// The cookie is "<expiry>.<signature>", signed with HMAC-SHA256 over a key derived from a random
// per-install secret (data/panel-secret) and the password. Sessions survive restarts; changing
// PANEL_PASSWORD (or deleting the secret file) signs every browser out. Nothing else is stored.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.js';

export const COOKIE = 'etm_session';
export const SESSION_DAYS = 30;
const SECRET_FILE = path.join(DATA_DIR, 'panel-secret');

function installSecret() {
  try {
    const s = fs.readFileSync(SECRET_FILE, 'utf8').trim();
    if (s.length >= 32) return s;
  } catch {
    /* first start */
  }
  const s = crypto.randomBytes(32).toString('hex');
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(SECRET_FILE, s, { mode: 0o600 });
  return s;
}

/**
 * @param {string} password  the panel password
 * @param {{secret?: string, now?: () => number}} [opts]  secret and clock (for tests)
 */
export function createAuth(password, { secret = installSecret(), now = Date.now } = {}) {
  const key = crypto.createHmac('sha256', secret).update(`panel-session:${password}`).digest();
  const sign = (exp) => crypto.createHmac('sha256', key).update(String(exp)).digest('base64url');
  const same = (a, b) => {
    // Compare digests so lengths always match and the comparison is constant-time.
    const h = (s) => crypto.createHash('sha256').update(s).digest();
    return crypto.timingSafeEqual(h(a), h(b));
  };

  return {
    checkPassword: (given) => typeof given === 'string' && same(given, password),
    /** A new session token and its lifetime in seconds. */
    issue() {
      const maxAge = SESSION_DAYS * 86400;
      const exp = Math.floor(now() / 1000) + maxAge;
      return { token: `${exp}.${sign(exp)}`, maxAge };
    },
    verify(token) {
      const m = /^(\d{1,12})\.([\w-]{43})$/.exec(token || '');
      if (!m) return false;
      if (Number(m[1]) * 1000 <= now()) return false;
      return same(m[2], sign(m[1]));
    },
  };
}

/**
 * Slows down password guessing, per client address: the first 5 wrong passwords are free, then
 * each one locks that address out for twice as long as the last (30 s, 1 min, 2 min … 15 min).
 * A correct password clears the count.
 */
export function createThrottle({ free = 5, baseMs = 30000, maxMs = 15 * 60000, now = Date.now } = {}) {
  const book = new Map();
  return {
    /** Seconds until this address may try again (0 = now). */
    wait(ip) {
      const e = book.get(ip);
      return e ? Math.max(0, Math.ceil((e.until - now()) / 1000)) : 0;
    },
    fail(ip) {
      const e = book.get(ip) || { fails: 0, until: 0 };
      e.fails += 1;
      if (e.fails > free) e.until = now() + Math.min(maxMs, baseMs * 2 ** (e.fails - free - 1));
      book.set(ip, e);
      if (book.size > 10000) book.delete(book.keys().next().value);
    },
    succeed: (ip) => book.delete(ip),
  };
}

/** The value of one cookie from a Cookie header. */
export function readCookie(header, name) {
  for (const part of (header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return '';
}

/** Only same-site paths may be a post-sign-in destination ("/x", never "//evil" or "/\\evil"). */
export const safeNext = (next) => (typeof next === 'string' && /^\/(?![/\\])/.test(next) ? next : '/');
