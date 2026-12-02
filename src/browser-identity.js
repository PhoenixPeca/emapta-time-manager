// Present the automated browser as current Google Chrome on Windows 11 Pro (x64),
// the browser an office PC would use. Every place a page can read the browser's identity
// is kept consistent: the User-Agent header, navigator.userAgent, navigator.platform,
// and User-Agent Client Hints (Sec-CH-UA-* headers and navigator.userAgentData).
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.js';

const CACHE_FILE = path.join(DATA_DIR, 'chrome-version.json');
const CACHE_MS = 24 * 60 * 60 * 1000;
// Google's public version history for Chrome stable on Windows x64.
const VERSION_API = 'https://versionhistory.googleapis.com/v1/chrome/platforms/win64/channels/stable/versions?pageSize=1';
// Used only when the version service cannot be reached and nothing is cached.
const FALLBACK_VERSION = '159.0.8154.34';
// Windows 11 reports platform version 13.0.0 or higher in Client Hints (Windows 10 reports 1–10).
// 19.0.0 corresponds to Windows 11 24H2.
const WIN11_PLATFORM_VERSION = '19.0.0';

async function fetchLatest() {
  const res = await fetch(VERSION_API, { signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const body = await res.json();
  const v = body.versions?.[0]?.version;
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(v || '')) throw new Error('unexpected response');
  return v;
}

/** Latest Chrome stable version for Windows, cached for a day. CHROME_VERSION in .env pins it. */
export async function chromeVersion(note = () => {}) {
  if (process.env.CHROME_VERSION) return process.env.CHROME_VERSION;
  let cached = null;
  try {
    cached = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
    if (Date.now() - cached.checkedAt < CACHE_MS) return cached.version;
  } catch {
    /* no cache yet */
  }
  try {
    const version = await fetchLatest();
    fs.writeFileSync(CACHE_FILE, JSON.stringify({ version, checkedAt: Date.now() }));
    return version;
  } catch (e) {
    const version = cached?.version || FALLBACK_VERSION;
    note(`Could not look up the latest Chrome version (${e.message}); using ${version}`);
    return version;
  }
}

/** Build the full identity for a Chrome version like "159.0.8154.34". */
export function windowsChromeIdentity(fullVersion) {
  const major = fullVersion.split('.')[0];
  // Chrome's reduced User-Agent: minor/build/patch are always 0.0.0.
  const userAgent = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
  const grease = { brand: 'Not.A/Brand', version: '99' };
  return {
    userAgent,
    // Chrome adds the q-weights itself.
    acceptLanguage: 'en-US,en',
    platform: 'Win32',
    userAgentMetadata: {
      brands: [grease, { brand: 'Google Chrome', version: major }, { brand: 'Chromium', version: major }],
      fullVersionList: [
        { brand: grease.brand, version: `${grease.version}.0.0.0` },
        { brand: 'Google Chrome', version: fullVersion },
        { brand: 'Chromium', version: fullVersion },
      ],
      fullVersion,
      platform: 'Windows',
      platformVersion: WIN11_PLATFORM_VERSION,
      architecture: 'x86',
      model: '',
      mobile: false,
      bitness: '64',
      wow64: false,
    },
  };
}

export async function resolveIdentity(note) {
  return windowsChromeIdentity(await chromeVersion(note));
}

/** Apply the identity to one page through the DevTools protocol (covers Client Hints). */
export async function applyIdentity(page, identity) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Network.setUserAgentOverride', identity);
  await cdp.send('Emulation.setUserAgentOverride', identity);
  return cdp;
}
