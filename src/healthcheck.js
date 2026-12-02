// The container's health check (Dockerfile HEALTHCHECK, every 30 s). Exit 0 = healthy.
//
// Docker only *marks* a container unhealthy; it doesn't restart it. So this check does: after 4
// failed checks in a row (about 2 minutes: the panel not answering, the scheduler loop stuck, or
// Chrome failing its checks), it stops the app, and the compose restart policy starts it again.
// - It never stops the app while a run is in progress (that could cut off a clock action).
// - The app is asked to stop gracefully first; if it is hung and still there 2 minutes later,
//   it is killed.
// - At most 3 restarts an hour: if restarting doesn't help (say Chrome is broken in the image),
//   the container stays up and marked unhealthy instead of restarting forever, and an alert says so.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PORT = process.env.PORT || 4317;
const STATE_FILE = path.join(os.tmpdir(), 'etm-healthcheck.json');
// Written by server.js at startup (same path there).
const PID_FILE = path.join(os.tmpdir(), 'etm-server.pid');
const FAILS_BEFORE_RESTART = 4;
const MAX_RESTARTS_PER_HOUR = 3;
const KILL_AFTER_MS = 2 * 60 * 1000;

const load = () => {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  } catch {
    return { fails: 0, restarts: [], termAt: null, gaveUpAt: null };
  }
};
const save = (s) => fs.writeFileSync(STATE_FILE, JSON.stringify(s));
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function notify(title, message) {
  try {
    const { config } = await import('./config.js');
    if (!config.pushover.token || !config.pushover.user) return;
    const { sendPushover } = await import('./pushover.js');
    await Promise.race([sendPushover({ title, message, priority: 0 }), new Promise((r) => setTimeout(r, 10000))]);
  } catch {
    /* best effort */
  }
}

async function main() {
  const s = load();
  let body = null;
  let ok = false;
  try {
    const res = await fetch(`http://127.0.0.1:${PORT}/healthz`, { signal: AbortSignal.timeout(10000) });
    body = await res.json().catch(() => null);
    ok = res.ok;
  } catch (e) {
    body = { error: e.message };
  }

  if (ok) {
    if (s.fails || s.termAt) save({ ...s, fails: 0, termAt: null, termPid: null });
    return 0;
  }

  // { pid, startedAt }: after a container restart the new app often has the same pid, so the
  // start time tells the two apart.
  let pid = null;
  let token = null;
  try {
    const p = JSON.parse(fs.readFileSync(PID_FILE, 'utf8'));
    pid = Number(p.pid) || null;
    token = `${p.pid}:${p.startedAt}`;
  } catch {
    /* app not started yet */
  }

  // A stop request belongs to the process it was sent to; a new process starts with a clean slate.
  if (s.termPid && s.termPid !== token) {
    s.termAt = null;
    s.termPid = null;
    s.fails = 0;
  }

  s.fails = (s.fails || 0) + 1;
  const why = body?.error || (body?.ticking === false ? 'scheduler loop stuck' : body?.browserOk === false ? `Chrome failing: ${body?.browser?.error || 'unknown'}` : 'unhealthy');
  console.log(`Unhealthy (${s.fails} in a row): ${why}`);

  if (s.termAt && pid && alive(pid) && Date.now() - s.termAt > KILL_AFTER_MS) {
    console.log('App did not stop after being asked; killing it');
    process.kill(pid, 'SIGKILL');
  } else if (s.fails >= FAILS_BEFORE_RESTART && !s.termAt && pid && alive(pid) && body?.running !== true) {
    const hourAgo = Date.now() - 3600 * 1000;
    s.restarts = (s.restarts || []).filter((t) => t > hourAgo);
    if (s.restarts.length < MAX_RESTARTS_PER_HOUR) {
      s.restarts.push(Date.now());
      s.termAt = Date.now();
      s.termPid = token;
      save(s);
      console.log('Restarting the app');
      await notify('Emapta Time Manager · Restarting', `The app was unhealthy for about 2 minutes (${why}). Restarting it.`);
      process.kill(pid, 'SIGTERM');
      return 1;
    }
    if (!s.gaveUpAt || s.gaveUpAt < hourAgo) {
      s.gaveUpAt = Date.now();
      await notify('Emapta Time Manager · Still unhealthy', `Restarted ${MAX_RESTARTS_PER_HOUR} times in the last hour and still unhealthy (${why}). Not restarting again for now; check the host (docker compose logs).`);
    }
  }
  save(s);
  return 1;
}

main().then(
  (code) => process.exit(code),
  () => process.exit(1),
);
