import crypto from 'node:crypto';
import fs from 'node:fs';
import express from 'express';
import path from 'node:path';
import { config, configStatus, loadSettings, ROOT, RUNS_FILE, SHOTS_DIR, TIMEZONE } from './config.js';
import * as runnerState from './runner.js';
import { abortRun, clearRuns, deleteRun, events, getRun, isRunning, listRuns, resetApp, resetSession, startRun, STEPS, waitForIdle } from './runner.js';
import { applyAutoSchedule, initScheduler, nextRun, schedulerHealth, stopScheduler, updateSchedule } from './scheduler.js';
import { testImap } from './imap.js';
import { sendPushover } from './pushover.js';
import { liveAllowed } from './shift.js';
import { addDays, autoVerdict, isReviewed, minutesToNextAction, loadPlan, markReviewed, nextAction, nextWeekStart, savePlan, setDay, setTimes, windowDates, zonedNow } from './clockplan.js';
import { loadHolidays, manualCooldownLeft } from './holidays.js';
import { siteStatus } from './site.js';
import { checkBrowser, healthStatus, startHealthChecks, stopHealthChecks } from './health.js';
import { probeExit } from './network.js';
import os from 'node:os';
import { COOKIE, createAuth, createThrottle, readCookie, safeNext } from './panel-auth.js';

// A stray promise rejection (e.g. from a page event handler) is logged, never fatal: crashing
// would cut off a clock action in progress. An uncaught exception leaves state unknown: log, exit,
// and let the container restart policy bring the app back (interrupted actions are reconciled).
process.on('unhandledRejection', (e) => console.error('Unhandled rejection:', e?.stack || e));
process.on('uncaughtException', (e) => {
  console.error('Uncaught exception:', e?.stack || e);
  process.exit(1);
});

const app = express();
app.disable('x-powered-by');
if (config.trustProxy) app.set('trust proxy', config.trustProxy);
// Behind a proxy, a request is "secure" only by the proxy's word (trusted hops only).
const isHttps = (req) => (config.trustProxy ? req.secure : false);

// Healthy means the scheduler loop is ticking: a stuck loop would silently skip clock actions.

// Security headers. The panel can press a real clock-in button, so it must never be framed by
// another site (clickjacking), and it loads nothing from elsewhere.
app.use((req, res, next) => {
  if (isHttps(req)) res.set('Strict-Transport-Security', 'max-age=31536000');
  res.set({
    'X-Frame-Options': 'DENY',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
    'Content-Security-Policy':
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'",
  });
  next();
});

// With PANEL_PASSWORD set, everything except the sign-in page (and what it needs to draw) asks
// for a session: pages redirect to /login, API calls get 401 so the panel can send you there.
const auth = config.panelPassword ? createAuth(config.panelPassword) : null;
const throttle = createThrottle();
// Across all addresses too, so guessing from many addresses at once is slowed as well.
const globalThrottle = createThrottle({ free: 20, baseMs: 60000 });
// What a visitor can load without signing in: the sign-in page alone. It names nothing.
const OPEN_PATHS = /^\/(login(\.html|\.js|\.css)?|favicon\.ico)$/;
const signedIn = (req) => Boolean(auth?.verify(readCookie(req.headers.cookie, COOKIE)));
const cookieFlags = (req) => `Path=/; HttpOnly; SameSite=Strict${isHttps(req) ? '; Secure' : ''}`;
// Healthy means the app can do its job: the scheduler loop is ticking (a stuck loop would
// silently skip clock actions) and Chrome passes its checks (see health.js). The container's
// health check (healthcheck.js) restarts the app when this stays unhealthy.
// Details (versions, disk, times) only for the container's own check (loopback) or a signed-in
// browser; anyone else gets just { ok }, enough for an uptime monitor.
const LOOPBACK = /^(::ffff:)?127\.|^::1$/;
app.get('/healthz', (req, res) => {
  const health = schedulerHealth();
  const h = healthStatus();
  const ok = health.ticking && h.browserOk;
  res.set('Cache-Control', 'no-store');
  // A request through a proxy on this machine also arrives from loopback; the proxy's
  // forwarding header gives it away, so it gets the public answer.
  const local = LOOPBACK.test(req.socket.remoteAddress || '') && !req.headers['x-forwarded-for'] && !req.headers.forwarded;
  const detail = local || !auth || signedIn(req);
  res.status(ok ? 200 : 503).json(detail ? { ok, running: isRunning(), ...health, ...h } : { ok });
});

if (auth) {
  app.use((req, res, next) => {
    if (OPEN_PATHS.test(req.path) || (req.path === '/api/login' && req.method === 'POST')) return next();
    if (signedIn(req)) return next();
    res.set('Cache-Control', 'no-store');
    if (req.path.startsWith('/api/') || req.path.startsWith('/shots/')) return res.status(401).json({ error: 'Sign in required', signIn: true });
    if (req.method !== 'GET' && req.method !== 'HEAD') return res.status(401).send('Sign in required');
    res.redirect(302, `/login?next=${encodeURIComponent(req.originalUrl)}`);
  });
}
// Requests that change anything must come from the panel itself. A page on another site can
// make the browser send a simple form POST to localhost (CSRF), which would, for example, clear
// the clock calendar. Requiring JSON forces a CORS preflight that other origins fail, and the
// Origin / Sec-Fetch-Site checks refuse cross-site requests outright.
const LOCAL_HOSTS = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;
app.use('/api', (req, res, next) => {
  if (req.method === 'GET' || req.method === 'HEAD') return next();
  const site = req.headers['sec-fetch-site'];
  if (site && !['same-origin', 'none'].includes(site)) return res.status(403).json({ error: 'Cross-site request refused' });
  const origin = req.headers.origin;
  if (origin) {
    let host = '';
    try {
      host = new URL(origin).host;
    } catch {
      /* malformed */
    }
    if (host !== req.headers.host) return res.status(403).json({ error: 'Cross-origin request refused' });
  }
  // Without a panel password, only accept requests addressed to this machine by name: a DNS
  // rebinding page (attacker.example resolving to 127.0.0.1) arrives with its own Host header.
  if (!config.panelPassword && !LOCAL_HOSTS.test(req.headers.host || '')) {
    return res.status(403).json({ error: 'Set PANEL_PASSWORD to use the panel from another address' });
  }
  // The panel sends this header on every request, with or without a body.
  if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) {
    return res.status(415).json({ error: 'Requests must be JSON' });
  }
  next();
});
app.use(express.json({ limit: '32kb' }));

// Sign-in page. Without a panel password there is nothing to sign in to.
app.get('/login', (req, res) => {
  if (!auth || signedIn(req)) return res.redirect(302, safeNext(req.query.next));
  res.set('Cache-Control', 'no-store').sendFile(path.join(ROOT, 'public', 'login.html'));
});
app.post('/api/login', async (req, res) => {
  if (!auth) return res.json({ ok: true, next: '/' });
  const ip = req.ip || req.socket.remoteAddress || '?';
  const wait = Math.max(throttle.wait(ip), globalThrottle.wait('*'));
  if (wait) return res.status(429).json({ error: `Too many attempts. Try again in ${wait < 60 ? `${wait} s` : `${Math.ceil(wait / 60)} min`}.`, wait });
  if (!auth.checkPassword(req.body?.password)) {
    throttle.fail(ip);
    globalThrottle.fail('*');
    await new Promise((r) => setTimeout(r, 400)); // every wrong guess costs time
    console.warn(`Panel sign-in refused (wrong password) from ${ip}`);
    return res.status(401).json({ error: 'Incorrect password.' });
  }
  throttle.succeed(ip);
  globalThrottle.succeed('*');
  const { token, maxAge } = auth.issue();
  res.set('Set-Cookie', `${COOKIE}=${token}; Max-Age=${maxAge}; ${cookieFlags(req)}`);
  res.json({ ok: true, next: safeNext(req.body?.next) });
});
app.post('/api/logout', (req, res) => {
  res.set('Set-Cookie', `${COOKIE}=; Max-Age=0; ${cookieFlags(req)}`);
  res.json({ ok: true });
});
app.use(express.static(path.join(ROOT, 'public')));
app.use('/shots', express.static(SHOTS_DIR, { maxAge: '1h' }));

const summary = (r) => r && { ...r, log: undefined };

app.get('/api/state', (_req, res) => {
  res.json({
    running: isRunning(),
    steps: STEPS,
    config: configStatus(),
    clockActionsUnlocked: liveAllowed(),
    signIn: Boolean(auth),
    health: healthStatus(),
    schedule: loadSettings().schedule,
    timezone: TIMEZONE,
    nextRun: nextRun(),
    runs: listRuns().slice(0, 50).map(summary),
  });
});

app.get('/api/runs/:id', (req, res) => {
  const run = getRun(req.params.id);
  run ? res.json(run) : res.status(404).json({ error: 'No such run' });
});

app.post('/api/run', (req, res) => {
  const { action = 'capture', live = false } = req.body || {};
  try {
    const { run } = startRun('manual', { action, live: live === true });
    res.status(202).json(summary(run));
  } catch (e) {
    res.status({ BUSY: 409, LOCKED: 403, BAD: 400 }[e.code] || 500).json({ error: e.message });
  }
});

app.put('/api/schedule', (req, res) => {
  try {
    const schedule = updateSchedule(req.body || {});
    res.json({ schedule, nextRun: nextRun() });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.delete('/api/runs/:id', (req, res) => {
  try {
    res.json({ deleted: deleteRun(req.params.id) });
  } catch (e) {
    res.status({ NOT_FOUND: 404, BUSY: 409 }[e.code] || 500).json({ error: e.message });
  }
});

app.delete('/api/runs', (_req, res) => {
  res.json({ deleted: clearRuns() });
});

// ---- Clock calendar ----
function calendarState() {
  const plan = loadPlan();
  const dates = windowDates(plan);
  const hol = loadHolidays();
  const { date: today, minutes } = zonedNow(plan.timezone);
  return {
    today,
    nowMinutes: minutes,
    timezone: plan.timezone,
    times: plan.times,
    graceMinutes: plan.graceMinutes,
    dates,
    days: Object.fromEntries(dates.map((d) => [d, plan.days[d] || { in: false, out: false, results: {} }])),
    holidays: hol.holidays.filter((h) => h.date >= dates[0] && h.date <= dates.at(-1)),
    holidayCountries: hol.countries,
    holidayYears: hol.years || [],
    holidaysFetchedAt: hol.fetchedAt,
    autoWeekdays: plan.autoWeekdays,
    // Weekdays auto-schedule can't decide yet: their year's holiday list isn't loaded.
    autoWaiting: dates.filter((d) => autoVerdict(d, hol).unknown && !plan.days[d]?.manual),
    next: nextAction(plan),
    live: liveAllowed(),
    nextWeek: (() => {
      const start = nextWeekStart(today);
      return { start, end: addDays(start, 6), reviewed: isReviewed(plan, start) };
    })(),
  };
}

app.get('/api/calendar', (_req, res) => res.json(calendarState()));

app.put('/api/calendar/days/:date', (req, res) => {
  try {
    const plan = loadPlan();
    const { in: inOn, out: outOn } = req.body || {};
    setDay(plan, req.params.date, { in: inOn, out: outOn });
    savePlan(plan);
    res.json(calendarState());
  } catch (e) {
    res.status(e.code === 'BAD' ? 400 : 500).json({ error: e.message });
  }
});

app.put('/api/calendar/times', (req, res) => {
  try {
    const plan = loadPlan();
    setTimes(plan, req.body || {});
    savePlan(plan);
    res.json(calendarState());
  } catch (e) {
    res.status(e.code === 'BAD' ? 400 : 500).json({ error: e.message });
  }
});

// Auto-schedule on or off. Switching it on fills the window straight away.
app.put('/api/calendar/auto', (req, res) => {
  const { on } = req.body || {};
  if (typeof on !== 'boolean') return res.status(400).json({ error: 'Expected { on: true|false }' });
  const plan = loadPlan();
  plan.autoWeekdays = on;
  savePlan(plan);
  const changes = applyAutoSchedule();
  res.json({ ...calendarState(), autoChanged: changes.length });
});

// Presets over the whole window: weekdays that are not Philippine holidays, or clear everything.
// Both hand every day back to auto-schedule; Clear also switches auto-schedule off, so the
// calendar stays empty.
app.post('/api/calendar/preset', (req, res) => {
  const { preset } = req.body || {};
  const plan = loadPlan();
  if (preset === 'clear') plan.autoWeekdays = false;
  const hol = new Set(loadHolidays().holidays.filter((h) => h.country === 'PH').map((h) => h.date));
  const skipped = [];
  for (const date of windowDates(plan)) {
    const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
    const on = preset === 'weekdays' ? weekday >= 1 && weekday <= 5 && !hol.has(date) : false;
    for (const which of ['in', 'out']) {
      try {
        setDay(plan, date, { [which]: on }, new Date(), { by: 'preset' });
      } catch {
        skipped.push(`${date} ${which}`);
      }
    }
  }
  savePlan(plan);
  res.json({ ...calendarState(), skipped });
});

// Confirm next week as it stands (stops this week's reminders).
app.post('/api/calendar/confirm-week', (_req, res) => {
  const plan = loadPlan();
  markReviewed(plan, nextWeekStart(zonedNow(plan.timezone).date));
  savePlan(plan);
  res.json(calendarState());
});

app.post('/api/holidays/refresh', (_req, res) => {
  const wait = manualCooldownLeft();
  if (wait) return res.status(429).json({ error: `Holidays were fetched moments ago. Try again in ${wait} min.` });
  try {
    const { run } = startRun('manual', { action: 'holidays' });
    res.status(202).json(summary(run));
  } catch (e) {
    res.status(e.code === 'BUSY' ? 409 : 500).json({ error: e.message });
  }
});

app.post('/api/session/reset', (_req, res) => {
  try {
    resetSession();
    res.json({ ok: true });
  } catch (e) {
    res.status(409).json({ error: e.message });
  }
});

// Factory reset. The body must say so, so no stray request can wipe the app.
app.post('/api/reset-app', (req, res) => {
  if (req.body?.confirm !== 'RESET') return res.status(400).json({ error: 'Type RESET to confirm' });
  try {
    const removed = resetApp();
    updateSchedule({}); // settings are gone: put the default schedule back in force
    console.log(`App reset from the panel: removed ${removed.join(', ') || 'nothing'}`);
    res.json({ ok: true, removed });
  } catch (e) {
    res.status(e.code === 'BUSY' ? 409 : 500).json({ error: e.message });
  }
});

// Check Chrome now (from the panel's Test button). Refused during a run.
app.post('/api/test/browser', async (_req, res) => {
  if (isRunning()) return res.status(409).json({ error: 'A run is in progress (it uses Chrome); try again after it finishes.' });
  const r = await checkBrowser({ force: true });
  if (!r) return res.status(409).json({ error: 'A Chrome check is already running' });
  res.status(r.ok ? 200 : 500).json({ ...r, health: healthStatus(), error: r.ok ? undefined : r.error });
});

// Which address the browser leaves from, and whether that is Tor (the panel's Network Test).
// Starts its own throwaway Chrome, so it waits for a run to finish like the Chrome test.
app.post('/api/test/network', async (_req, res) => {
  if (isRunning()) return res.status(409).json({ error: 'A run is in progress; try again after it finishes.' });
  const r = await probeExit();
  if (!r) return res.status(409).json({ error: 'A network check is already running' });
  res.status(r.ok ? 200 : 500).json({ ...r, health: healthStatus(), error: r.ok ? undefined : r.error });
});

app.post('/api/test/imap', async (_req, res) => {
  try {
    res.json({ ok: true, ...(await testImap()) });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.post('/api/test/pushover', async (_req, res) => {
  try {
    await sendPushover({ title: 'Emapta Time Manager', message: 'Test notification: Pushover is connected.' });
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.get('/api/events', (req, res) => {
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  res.flushHeaders();
  const send = (run) => res.write(`data: ${JSON.stringify({ run, running: isRunning(), nextRun: nextRun() })}\n\n`);
  events.on('run', send);
  const sendHistory = (h) => res.write(`data: ${JSON.stringify({ history: h, running: isRunning(), nextRun: nextRun() })}\n\n`);
  events.on('history', sendHistory);
  const sendReload = () => res.write(`data: ${JSON.stringify({ reload: true, running: isRunning(), nextRun: nextRun() })}\n\n`);
  events.on('external', sendReload);
  const ping = setInterval(() => res.write(': ping\n\n'), 25000);
  req.on('close', () => {
    events.off('run', send);
    events.off('history', sendHistory);
    events.off('external', sendReload);
    clearInterval(ping);
  });
});

// Runs started from the command line write the shared run list from another process.
// Notice those changes and tell open panels to refresh.
let seenMtime = 0;
setInterval(() => {
  let mtime = 0;
  try {
    mtime = fs.statSync(RUNS_FILE).mtimeMs;
  } catch {
    return;
  }
  if (mtime !== seenMtime) {
    const external = mtime !== runnerState.lastOwnWrite;
    seenMtime = mtime;
    if (external) events.emit('external');
  }
}, 1000).unref();

initScheduler();
const server = app.listen(config.port, config.host, () => {
  // For the container health check, which restarts this process if it stays unhealthy.
  try {
    fs.writeFileSync(path.join(os.tmpdir(), 'etm-server.pid'), JSON.stringify({ pid: process.pid, startedAt: Date.now() }));
  } catch (e) {
    console.warn(`Could not write the pid file: ${e.message}`);
  }
  // Chrome and disk checks stay clear of runs and of the 20 minutes before a clock action.
  startHealthChecks({
    isBusy: () => {
      if (isRunning()) return true;
      const m = minutesToNextAction(loadPlan());
      return m != null && m <= 20;
    },
  });
  const c = configStatus();
  const h = schedulerHealth();
  console.log(`Emapta Time Manager panel listening on http://${config.host}:${config.port}`);
  console.log(`Schedules run on ${TIMEZONE}: it is ${h.manilaNow} there (server UTC ${new Date().toISOString()})`);
  console.log(
    `Config · MyEmapta ${c.emapta.ready ? 'set' : 'MISSING'} · mailbox ${c.imap.ready ? 'set' : 'MISSING'} · Pushover ${c.pushover.ready ? 'set' : 'MISSING'} · clock actions ${process.env.ALLOW_CLOCK_ACTIONS === 'yes' ? 'LIVE' : 'dry run'}`,
  );
  const n = c.network;
  if (n.error) console.warn(`Network setting is invalid, so every run will stop before opening MyEmapta: ${n.error}`);
  else console.log(`Network · ${n.via === 'direct' ? 'direct' : n.via === 'tor' ? `Tor via ${n.proxy}, exits only in ${n.exitCountries.join(', ').toUpperCase()}` : `proxy ${n.proxy}`}`);
  const st = siteStatus();
  console.log(`Site profile · ${st.source === 'built-in' ? 'built-in' : `${st.source} + built-in fallbacks`}${st.problems.length ? ` · ${st.problems.length} problem(s), see above` : ''}`);
  if (config.panelPassword && config.panelPassword.length < 12) {
    console.warn('PANEL_PASSWORD is shorter than 12 characters. Use a long random one if the panel is reachable from the internet.');
  }
  if (config.panelPassword && !config.trustProxy) {
    console.warn('Sign-in runs over the connection as it arrives. If the panel is public, put it behind an HTTPS reverse proxy and set TRUST_PROXY=1.');
  }
  if (config.host !== '127.0.0.1' && !config.panelPassword) {
    console.warn('Panel is reachable beyond localhost without a password. Set PANEL_PASSWORD if this port is exposed.');
  }
});

// Shutting down waits for a run in progress (a clock action takes about 15 s once signed in), so
// a deploy or restart does not cut off a press. compose.yaml gives the container 90 s to stop.
// A second signal, or the time limit, stops at once; whatever was cut off is reconciled on start.
const SHUTDOWN_WAIT_MS = Number(process.env.SHUTDOWN_WAIT_SEC || 75) * 1000;
let shuttingDown = false;
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, async () => {
    if (shuttingDown) {
      console.log(`${sig} received again, stopping now`);
      process.exit(0);
    }
    shuttingDown = true;
    console.log(`${sig} received, shutting down`);
    stopScheduler();
    stopHealthChecks();
    server.close();
    server.closeAllConnections?.();
    if (isRunning()) {
      const run = runnerState.currentRun();
      if (run && !run.action?.startsWith('clock-')) abortRun('Stopped: the app is shutting down');
      console.log(`Waiting up to ${SHUTDOWN_WAIT_MS / 1000}s for run ${run?.id ?? ''} to finish`);
      const idle = await waitForIdle(SHUTDOWN_WAIT_MS);
      if (!idle) console.warn('Run still going at the shutdown limit; stopping anyway');
    }
    process.exit(0);
  });
}
