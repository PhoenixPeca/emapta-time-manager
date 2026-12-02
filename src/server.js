import crypto from 'node:crypto';
import fs from 'node:fs';
import express from 'express';
import path from 'node:path';
import { config, configStatus, loadSettings, ROOT, RUNS_FILE, SHOTS_DIR, TIMEZONE } from './config.js';
import * as runnerState from './runner.js';
import { abortRun, clearRuns, deleteRun, events, getRun, isRunning, listRuns, resetSession, startRun, STEPS, waitForIdle } from './runner.js';
import { initScheduler, nextRun, schedulerHealth, stopScheduler, updateSchedule } from './scheduler.js';
import { testImap } from './imap.js';
import { sendPushover } from './pushover.js';
import { liveAllowed } from './shift.js';
import { addDays, isReviewed, loadPlan, markReviewed, nextAction, nextWeekStart, savePlan, setDay, setTimes, windowDates, zonedNow } from './clockplan.js';
import { loadHolidays, manualCooldownLeft } from './holidays.js';
import { siteStatus } from './site.js';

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

// Healthy means the scheduler loop is ticking: a stuck loop would silently skip clock actions.
app.get('/healthz', (_req, res) => {
  const health = schedulerHealth();
  res.status(health.ticking ? 200 : 503).json({ ok: health.ticking, running: isRunning(), ...health });
});

// Security headers. The panel can press a real clock-in button, so it must never be framed by
// another site (clickjacking), and it loads nothing from elsewhere.
app.use((_req, res, next) => {
  res.set({
    'X-Frame-Options': 'DENY',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy':
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'",
  });
  next();
});

if (config.panelPassword) {
  const expected = Buffer.from(config.panelPassword);
  app.use((req, res, next) => {
    const [scheme, b64] = (req.headers.authorization || '').split(' ');
    const pass = scheme === 'Basic' && b64 ? Buffer.from(b64, 'base64').toString().split(':').slice(1).join(':') : '';
    const given = Buffer.from(pass);
    if (given.length === expected.length && crypto.timingSafeEqual(given, expected)) return next();
    res.set('WWW-Authenticate', 'Basic realm="Emapta Time Manager"').status(401).send('Password required');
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
app.use(express.static(path.join(ROOT, 'public')));
app.use('/shots', express.static(SHOTS_DIR, { maxAge: '1h' }));

const summary = (r) => r && { ...r, log: undefined };

app.get('/api/state', (_req, res) => {
  res.json({
    running: isRunning(),
    steps: STEPS,
    config: configStatus(),
    clockActionsUnlocked: liveAllowed(),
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
    setDay(plan, req.params.date, req.body || {});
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

// Presets over the whole window: weekdays that are not Philippine holidays, or clear everything.
app.post('/api/calendar/preset', (req, res) => {
  const { preset } = req.body || {};
  const plan = loadPlan();
  const hol = new Set(loadHolidays().holidays.filter((h) => h.country === 'PH').map((h) => h.date));
  const skipped = [];
  for (const date of windowDates(plan)) {
    const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
    const on = preset === 'weekdays' ? weekday >= 1 && weekday <= 5 && !hol.has(date) : false;
    for (const which of ['in', 'out']) {
      try {
        setDay(plan, date, { [which]: on });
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
  const c = configStatus();
  const h = schedulerHealth();
  console.log(`Emapta Time Manager panel listening on http://${config.host}:${config.port}`);
  console.log(`Schedules run on ${TIMEZONE}: it is ${h.manilaNow} there (server UTC ${new Date().toISOString()})`);
  console.log(
    `Config · MyEmapta ${c.emapta.ready ? 'set' : 'MISSING'} · mailbox ${c.imap.ready ? 'set' : 'MISSING'} · Pushover ${c.pushover.ready ? 'set' : 'MISSING'} · clock actions ${process.env.ALLOW_CLOCK_ACTIONS === 'yes' ? 'LIVE' : 'dry run'}`,
  );
  const st = siteStatus();
  console.log(`Site profile · ${st.source === 'built-in' ? 'built-in' : `${st.source} + built-in fallbacks`}${st.problems.length ? ` · ${st.problems.length} problem(s), see above` : ''}`);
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
