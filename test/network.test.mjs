// Offline tests for BROWSER_PROXY / Tor: parsing, launch options, and the exit check that runs
// before MyEmapta is opened. No browser, no network: fake pages answer the exit check.
import test from 'node:test';
import assert from 'node:assert/strict';
import { countriesFromEnv, proxyFromEnv } from '../src/config.js';
import { checkExit, EXIT_CHECK_URL, exitLine, exitStatus, networkLaunchOptions, probeExit } from '../src/network.js';

const TOR = { proxy: { server: 'socks5://tor:9050' }, torExitCountries: ['ph', 'sg', 'hk'], error: '' };
const PROXY = { proxy: { server: 'http://proxy:8080' }, torExitCountries: [], error: '' };
const DIRECT = { proxy: null, torExitCountries: [], error: '' };

test('BROWSER_PROXY is parsed into what Chromium takes', () => {
  assert.equal(proxyFromEnv(''), null);
  assert.equal(proxyFromEnv('  '), null);
  assert.deepEqual(proxyFromEnv('socks5://tor:9050'), { server: 'socks5://tor:9050' });
  assert.deepEqual(proxyFromEnv('http://me:p%40ss@proxy.example:8080'), { server: 'http://proxy.example:8080', username: 'me', password: 'p@ss' });
  // Chromium cannot sign in to SOCKS proxies; refuse rather than fail on every request.
  assert.throws(() => proxyFromEnv('socks5://me:pw@tor:9050'), /cannot sign in to a SOCKS proxy/);
  assert.throws(() => proxyFromEnv('ftp://h:21'), /must start with socks5/);
  assert.throws(() => proxyFromEnv('socks5://tor'), /host and a port/);
});

test('TOR_EXIT_COUNTRIES takes two-letter codes only', () => {
  assert.deepEqual(countriesFromEnv('ph,sg,hk'), ['ph', 'sg', 'hk']);
  assert.deepEqual(countriesFromEnv(' PH, sg  hk,ph'), ['ph', 'sg', 'hk']);
  assert.deepEqual(countriesFromEnv(''), []);
  assert.throws(() => countriesFromEnv('ph,phl'), /"phl" is not a two-letter/);
});

test('launch options: proxy and WebRTC policy only when a proxy is set; bad settings never go direct', () => {
  assert.deepEqual(networkLaunchOptions(DIRECT), { args: [] });
  const tor = networkLaunchOptions(TOR);
  assert.deepEqual(tor.proxy, { server: 'socks5://tor:9050' });
  assert.ok(tor.args.includes('--force-webrtc-ip-handling-policy=disable_non_proxied_udp'));
  assert.throws(
    () => networkLaunchOptions({ ...DIRECT, error: 'TOR_EXIT_COUNTRIES is set but BROWSER_PROXY is not' }),
    (e) => e.fatal === true && /Network setting/.test(e.message),
  );
});

/** A browser context whose one new page answers the exit check with `answer`. */
function fakeCtx(answer) {
  const ctx = { opened: [], closed: 0 };
  ctx.newPage = async () => ({
    async goto(url) {
      ctx.opened.push(url);
      if (answer instanceof Error) throw answer;
      return { text: async () => (typeof answer === 'string' ? answer : JSON.stringify(answer)) };
    },
    async close() {
      ctx.closed += 1;
    },
  });
  return ctx;
}

test('exit check: notes the Tor exit and its country, on one throwaway page', async () => {
  const ctx = fakeCtx({ IsTor: true, IP: '203.0.113.7', country: 'HK' });
  const notes = [];
  const res = await checkExit(ctx, (m) => notes.push(m), TOR);
  assert.deepEqual(res, { ip: '203.0.113.7', isTor: true, country: 'HK' });
  assert.deepEqual(ctx.opened, [EXIT_CHECK_URL, 'https://ipinfo.io/json']);
  assert.equal(ctx.closed, 1);
  assert.match(notes[0], /^Network: Tor exit 203\.0\.113\.7 · Hong Kong \(allowed: PH, SG, HK\)$/);
  // No country answer: noted without it, and the run goes on.
  const notes2 = [];
  const res2 = await checkExit(fakeCtx({ IsTor: true, IP: '203.0.113.8' }), (m) => notes2.push(m), TOR);
  assert.equal(res2.country, null);
  assert.match(notes2[0], /^Network: Tor exit 203\.0\.113\.8 \(allowed: PH, SG, HK\)$/);
});

test('notification line: where this run\'s traffic left from', async () => {
  const before = new Date(Date.now() - 1000).toISOString();
  await checkExit(fakeCtx({ IsTor: true, IP: '203.0.113.7', country: 'HK' }), () => {}, TOR);
  assert.equal(exitLine(before), 'From 203.0.113.7 (Hong Kong) via Tor');
  // An exit seen before this run started is not this run's.
  assert.equal(exitLine(new Date(Date.now() + 1000).toISOString()), null);
  // Country unknown, plain proxy, flagged country.
  const at = new Date().toISOString();
  assert.equal(exitLine(before, { source: 'run', checkedAt: at, via: 'tor', ip: '203.0.113.8', isTor: true, country: null }), 'From 203.0.113.8 via Tor');
  assert.equal(exitLine(before, { source: 'run', checkedAt: at, via: 'proxy', ip: '198.51.100.9', isTor: false, country: 'PH' }), 'From 198.51.100.9 (Philippines) via proxy');
  assert.equal(
    exitLine(before, { source: 'run', checkedAt: at, via: 'tor', ip: '203.0.113.9', isTor: true, country: 'DE', error: 'Exit 203.0.113.9 is in DE (per ipinfo.io), outside PH, SG, HK' }),
    "From 203.0.113.9 (Germany) via Tor · outside the allowed countries by ipinfo.io's map",
  );
  // The check failed (no address): the failure message already says why.
  await checkExit(fakeCtx(new Error('net::ERR_PROXY_CONNECTION_FAILED')), () => {}, TOR).catch(() => {});
  assert.equal(exitLine(before), null);
  // A panel test is not a run.
  assert.equal(exitLine(before, { source: 'test', checkedAt: at, via: 'tor', ip: '203.0.113.7', isTor: true, country: 'HK' }), null);
});

test('exit check: a country outside the allowed list is noted, not a reason to stop', async () => {
  const notes = [];
  const res = await checkExit(fakeCtx({ IsTor: true, IP: '203.0.113.9', country: 'DE' }), (m) => notes.push(m), TOR);
  assert.equal(res.country, 'DE');
  assert.match(notes[1], /outside PH, SG, HK; continuing/);
  assert.equal(exitStatus().ok, false);
});

test('exit check: Tor mode stops (retryably) when traffic is not leaving through Tor', async () => {
  const ctx = fakeCtx({ IsTor: false, IP: '198.51.100.1' });
  await assert.rejects(checkExit(ctx, () => {}, TOR), (e) => e.retryable === true && e.step === 'open' && /not a Tor exit; MyEmapta was not opened/.test(e.message));
  assert.equal(ctx.closed, 1);
});

test('exit check: an unreachable proxy stops the run before MyEmapta opens, retryably', async () => {
  const ctx = fakeCtx(new Error('page.goto: net::ERR_PROXY_CONNECTION_FAILED at https://check.torproject.org/api/ip'));
  await assert.rejects(checkExit(ctx, () => {}, TOR), (e) => e.retryable === true && /Tor is not reachable or not working \(ERR_PROXY_CONNECTION_FAILED\); MyEmapta was not opened$/.test(e.message));
  // A garbled answer counts the same.
  await assert.rejects(checkExit(fakeCtx('<html>blocked</html>'), () => {}, TOR), (e) => e.retryable === true);
  // The error is one the runner retries (a fresh browser, a new attempt), never a fatal one.
  const { isRetryable } = await import('../src/runner.js');
  await checkExit(ctx, () => {}, TOR).catch((e) => assert.equal(isRetryable(e), true));
});

test('exit check: a plain proxy is noted, not required to be Tor; no proxy means no check', async () => {
  const notes = [];
  await checkExit(fakeCtx({ IsTor: false, IP: '198.51.100.9' }), (m) => notes.push(m), PROXY);
  assert.match(notes[0], /^Network: proxy http:\/\/proxy:8080, exit 198\.51\.100\.9$/);
  const ctx = fakeCtx({ IsTor: true, IP: 'x' });
  assert.equal(await checkExit(ctx, () => {}, DIRECT), null);
  assert.deepEqual(ctx.opened, []);
});

/** A throwaway browser for probeExit whose page answers each URL from `answers`. */
function fakeLaunch(answers, seen = {}) {
  return async (opts) => {
    seen.opts = opts;
    seen.closed = false;
    return {
      async newPage() {
        return {
          async goto(url) {
            const a = answers[url];
            if (a === undefined || a instanceof Error) throw a || new Error(`unexpected ${url}`);
            return { text: async () => JSON.stringify(a) };
          },
        };
      },
      async close() {
        seen.closed = true;
      },
    };
  };
}

test('panel Network test: shows Tor, the exit and its country, through the same proxy as the runs', async () => {
  const seen = {};
  const r = await probeExit({ network: TOR, launch: fakeLaunch({ [EXIT_CHECK_URL]: { IsTor: true, IP: '203.0.113.7' }, 'https://ipinfo.io/json': { ip: '203.0.113.7', country: 'SG' } }, seen) });
  assert.equal(r.ok, true);
  assert.equal(r.via, 'tor');
  assert.equal(r.ip, '203.0.113.7');
  assert.equal(r.country, 'SG');
  assert.equal(r.source, 'test');
  assert.deepEqual(seen.opts.proxy, { server: 'socks5://tor:9050' });
  assert.ok(seen.opts.args.includes('--force-webrtc-ip-handling-policy=disable_non_proxied_udp'));
  assert.equal(seen.closed, true);
  assert.equal(exitStatus().ip, '203.0.113.7');
  assert.equal(exitStatus().checking, false);
});

test('panel Network test: problems are shown, never thrown', async () => {
  // Country lookup refused (ipinfo often rate-limits Tor): still fine, just no country.
  const noGeo = await probeExit({ network: TOR, launch: fakeLaunch({ [EXIT_CHECK_URL]: { IsTor: true, IP: '203.0.113.8' }, 'https://ipinfo.io/json': new Error('HTTP 429') }) });
  assert.equal(noGeo.ok, true);
  assert.equal(noGeo.country, null);
  // An exit outside the allowed countries (by ipinfo's map) is flagged.
  const outside = await probeExit({ network: TOR, launch: fakeLaunch({ [EXIT_CHECK_URL]: { IsTor: true, IP: '203.0.113.9' }, 'https://ipinfo.io/json': { country: 'DE' } }) });
  assert.equal(outside.ok, false);
  assert.match(outside.error, /in DE \(per ipinfo\.io\), outside PH, SG, HK/);
  // Tor expected but not used.
  const notTor = await probeExit({ network: TOR, launch: fakeLaunch({ [EXIT_CHECK_URL]: { IsTor: false, IP: '198.51.100.1' } }) });
  assert.equal(notTor.ok, false);
  assert.match(notTor.error, /not a Tor exit/);
  // Tor down.
  const down = await probeExit({ network: TOR, launch: fakeLaunch({ [EXIT_CHECK_URL]: new Error('net::ERR_PROXY_CONNECTION_FAILED') }) });
  assert.equal(down.ok, false);
  assert.match(down.error, /^Tor is not reachable \(ERR_PROXY_CONNECTION_FAILED\)$/);
  // Chrome would not start.
  const noChrome = await probeExit({ network: TOR, launch: async () => { throw new Error('Executable doesn\'t exist'); } });
  assert.equal(noChrome.ok, false);
  // Invalid settings: no browser started at all.
  let launched = false;
  const invalid = await probeExit({ network: { ...DIRECT, error: 'bad BROWSER_PROXY' }, launch: async () => { launched = true; } });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.via, 'invalid');
  assert.equal(launched, false);
});

test('panel Network test: with Tor off it shows the direct address, without a proxy', async () => {
  const seen = {};
  const r = await probeExit({ network: DIRECT, launch: fakeLaunch({ [EXIT_CHECK_URL]: { IsTor: false, IP: '192.0.2.10' }, 'https://ipinfo.io/json': { country: 'PH' } }, seen) });
  assert.equal(r.ok, true);
  assert.equal(r.via, 'direct');
  assert.equal(r.country, 'PH');
  assert.equal(seen.opts.proxy, undefined);
});

test('a run\'s exit check updates what the panel shows', async () => {
  await checkExit(fakeCtx({ IsTor: true, IP: '203.0.113.20' }), () => {}, TOR);
  assert.equal(exitStatus().source, 'run');
  assert.equal(exitStatus().ip, '203.0.113.20');
  assert.equal(exitStatus().ok, true);
  await checkExit(fakeCtx(new Error('net::ERR_PROXY_CONNECTION_FAILED')), () => {}, TOR).catch(() => {});
  assert.equal(exitStatus().ok, false);
  assert.match(exitStatus().error, /Tor is not reachable/);
});
