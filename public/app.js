const $ = (id) => document.getElementById(id);
const LETTERS = 'ABCDEFGH';
const state = { runs: [], steps: [], running: false, nextRun: null, schedule: null, config: null, selected: null, frameOverride: null, details: new Map() };
const developed = new Set();

// Every time on the panel is Philippine time, the zone the schedules run on, wherever it is viewed from.
const TZ = 'Asia/Manila';
const fmtDate = new Intl.DateTimeFormat('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: TZ }); // Mon 30 Nov, as in the calendar
const fmtTime = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: TZ });
const fmtClock = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false, timeZone: TZ });
const fmtRetry = new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit', hour12: true, timeZone: TZ });

function dur(a, b) {
  if (!a) return '';
  const s = Math.max(0, Math.round(((b ? new Date(b) : new Date()) - new Date(a)) / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
}
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const icon = (name) => `<svg class="ic" aria-hidden="true"><use href="#i-${name}"/></svg>`;

const ACTION_LABEL = { 'clock-in': 'Clock-in', 'clock-out': 'Clock-out' };
const TRIGGER_LABEL = { cli: 'CLI', schedule: 'Schedule', calendar: 'Calendar', 'calendar-warmup': 'Calendar', 'weekly-holidays': 'Weekly' };

/** What a run is: Screenshot, Warm-up, Holidays, or Clock-in / Clock-out. */
function kind(run) {
  if (run.trigger === 'calendar-warmup') return 'Warm-up';
  if (run.action === 'holidays') return 'Holidays';
  if (ACTION_LABEL[run.action]) return ACTION_LABEL[run.action];
  return 'Screenshot';
}
const isClock = (run) => Boolean(ACTION_LABEL[run.action]);
// Kept for the frame caption: "Clock-out · Dry run", "Warm-up", ...
const actionTag = (run) => (isClock(run) ? `${kind(run)} · ${run.mode === 'live' ? 'Live' : 'Dry run'}` : kind(run));

/** The time a clock action recorded, e.g. "4:06 PM", from its step detail. */
const clockTime = (run) => run.steps?.find((s) => s.key === 'shift')?.detail?.match(/\d{1,2}:\d{2}\s*[AP]M/i)?.[0] || '';

/** { cls, text (header), short (run list) } */
function outcome(run) {
  const k = kind(run);
  if (run.status === 'running') return { cls: 'live', text: 'Running', short: `${k} · running` };
  if (run.status === 'failed') {
    const pressed = run.mode === 'live' ? (run.clicked ? ' · Button was pressed' : ' · Not pressed') : '';
    return { cls: 'bad', text: `${run.error || 'Failed'}${pressed}`, short: `${k} · failed` };
  }
  if (isClock(run)) {
    const verb = run.action === 'clock-in' ? 'in' : 'out';
    if (run.outcome === 'done') return { cls: 'ok', text: `Clocked ${verb} at ${clockTime(run)}`, short: `${k} · ${clockTime(run)}` };
    if (run.outcome === 'already-done') return { cls: 'ok', text: `Already clocked ${verb}${clockTime(run) ? ` at ${clockTime(run)}` : ''}`, short: `${k} · no change` };
    return { cls: 'ok', text: 'Dry run passed · Not pressed', short: `${k} · dry run` };
  }
  if (k === 'Warm-up') return { cls: 'ok', text: 'Warm-up passed', short: 'Warm-up' };
  if (k === 'Holidays') return { cls: 'ok', text: 'Holidays updated', short: 'Holidays' };
  const sent = run.steps?.find((s) => s.key === 'notify')?.status === 'done';
  return { cls: 'ok', text: sent ? 'Screenshot sent' : 'Screenshot taken', short: 'Screenshot' };
}

function toast(msg, bad = false) {
  const t = $('toast');
  t.textContent = msg;
  t.className = `toast show${bad ? ' bad' : ''}`;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (t.className = 'toast'), 4200);
}

/**
 * Ask before doing something consequential. Resolves true only when the named action is chosen;
 * Escape, Cancel or a click outside the sheet resolve false. Cancel holds focus, so a stray Enter
 * never confirms. `danger` paints the confirm button red: for actions on the real account or
 * that can't be undone. `typeWord` asks for that word to be typed before the button unlocks.
 */
function confirmAction({ title, body = '', confirm, danger = false, typeWord = null }) {
  const dlg = $('confirm');
  if (dlg.open) dlg.close('cancel');
  $('confirm-title').textContent = title;
  $('confirm-body').textContent = body;
  const ok = $('confirm-ok');
  ok.textContent = confirm;
  ok.className = `btn ${danger ? 'danger' : 'primary'}`;
  const typed = $('confirm-type-input');
  $('confirm-type').hidden = !typeWord;
  typed.value = '';
  const matches = () => !typeWord || typed.value.trim().toUpperCase() === typeWord;
  ok.disabled = !matches();
  typed.oninput = () => (ok.disabled = !matches());
  // Enter in the field confirms only when the word is right (a form's Enter would press Cancel).
  typed.onkeydown = (e) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    if (matches()) dlg.close('ok');
  };
  if (typeWord) $('confirm-type-label').textContent = `Type ${typeWord} to confirm`;
  dlg.returnValue = 'cancel';
  return new Promise((resolve) => {
    dlg.addEventListener('close', () => resolve(dlg.returnValue === 'ok' && matches()), { once: true });
    dlg.showModal();
    (typeWord ? typed : $('confirm-cancel')).focus();
  });
}

// A click on the backdrop (outside the sheet) dismisses, like Escape.
$('confirm').addEventListener('click', (e) => {
  if (e.target !== e.currentTarget) return;
  const r = e.currentTarget.getBoundingClientRect();
  const inside = e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
  if (!inside) e.currentTarget.close('cancel');
});

/** Session ended (expired, password changed, signed out elsewhere): back to the sign-in page. */
function toSignIn() {
  location.replace(`/login?next=${encodeURIComponent(location.pathname)}${location.hash}`);
}

async function api(path, opts = {}) {
  const res = await fetch(path, { headers: { 'Content-Type': 'application/json' }, ...opts });
  const body = await res.json().catch(() => ({}));
  if (res.status === 401 && body.signIn) {
    toSignIn();
    throw new Error('Signed out. Sign in again to continue.');
  }
  if (!res.ok) throw new Error(body.error || res.statusText);
  return body;
}

/* ---------- Rail ---------- */
function renderRuns() {
  const el = $('runs');
  if (!state.runs.length) {
    el.innerHTML = '<p class="rail-hint">No runs</p>';
    return;
  }
  // Grouped by day (Manila): the date is printed once above its runs, so each run takes two
  // lines and far more of the history fits. The per-run date stays for the narrow strip.
  let day = null;
  el.innerHTML = state.runs
    .map((r) => {
      const o = outcome(r);
      const d = new Date(r.startedAt);
      const date = fmtDate.format(d);
      const head = date !== day ? `<h3 class="run-day">${date}</h3>` : '';
      day = date;
      const src = TRIGGER_LABEL[r.trigger];
      return `${head}<button class="run-item" type="button" data-id="${r.id}" aria-current="${r.id === state.selected}" aria-label="Run ${r.id}, ${date} ${fmtTime.format(d)}, ${esc(o.short)}${src ? `, ${src}` : ''}">
        <span class="run-line"><span class="edge run-code">Run ${r.id}<span class="t">${fmtTime.format(d)}</span></span>${src ? `<span class="run-src">${src}</span>` : ''}</span>
        <span class="run-date">${date}</span>
        <span class="run-out ${o.cls}">${esc(o.short)}</span>
      </button>`;
    })
    .join('');
}

const regionName = (code) => {
  try {
    return new Intl.DisplayNames(['en'], { type: 'region', style: 'short' }).of(code) || code;
  } catch {
    return code;
  }
};

/** Connections → Network: how the browser is set to connect, and where it last left from. */
function networkRow(row, n, x) {
  if (!n) return '';
  if (n.via === 'invalid') return row(false, 'Network', `Setting invalid: ${n.error}`);
  const mode = n.via === 'tor' ? 'Tor' : n.via === 'proxy' ? `Proxy ${n.proxy}` : 'Direct (Tor off)';
  // A result from before the settings changed says nothing about the current ones.
  const seen = x && x.checkedAt && x.via === n.via ? x : null;
  if (!seen) return row(null, 'Network', `${mode} · ${x?.checking ? 'Checking…' : 'not checked yet'}`, 'network', true);
  const when = `${seen.source === 'run' ? 'seen in a run' : 'checked'} ${ago(seen.checkedAt)}`;
  if (seen.error) return row(false, 'Network', `${seen.error} · ${when}`, 'network', true);
  const where = [seen.ip, seen.country && regionName(seen.country), n.via !== 'tor' && seen.isTor ? 'Tor' : null].filter(Boolean).join(' · ');
  return row(true, 'Network', `${n.via === 'tor' ? 'Tor active' : mode} · ${where} · ${when}`, 'network', true);
}

function renderSetup() {
  const c = state.config;
  if (!c) return;
  const row = (ok, label, sub, test, always = false) => `<li>
      <span class="${ok === null ? 'wait' : ok ? 'ok' : 'no'}">${icon(ok === null ? 'dash' : ok ? 'check' : 'x')}</span>
      <span>${label}</span>
      ${test && (ok || always) ? `<button class="rail-btn small" type="button" data-test="${test}">Test</button>` : '<span></span>'}
      <span class="sub">${esc(sub)}</span>
    </li>`;
  const h = state.health;
  const b = h?.browser;
  const chrome = !b || b.ok === null
    ? row(null, 'Chrome', b?.checking ? 'Checking…' : 'Not checked yet', 'browser', true)
    : row(b.ok, 'Chrome', b.ok ? `Working · checked ${ago(b.checkedAt)}` : `Failing: ${b.error || 'unknown error'}`, 'browser', true);
  const disk = h?.disk?.freeMB != null ? row(!h.disk.low, 'Disk', `${h.disk.freeMB >= 1024 ? `${(h.disk.freeMB / 1024).toFixed(1)} GB` : `${h.disk.freeMB} MB`} free${h.disk.low ? ' · running low' : ''}`) : '';
  // `row` also notes each status, for the folded summary line.
  const marks = [];
  const noted = (ok, label, ...rest) => (marks.push({ ok, label }), row(ok, label, ...rest));
  $('setup').innerHTML = [
    noted(c.emapta.ready, 'MyEmapta', c.emapta.ready ? c.emapta.username : 'Not set in .env'),
    noted(c.imap.ready, 'Mailbox', c.imap.ready ? `${c.imap.user} @ ${c.imap.host}` : 'Not set in .env', 'imap'),
    noted(c.pushover.ready, 'Pushover', c.pushover.ready ? 'Configured' : 'Not set in .env', 'pushover'),
    chrome && (marks.push({ ok: !b || b.ok === null ? null : b.ok, label: 'Chrome' }), chrome),
    networkRow(noted, c.network, h?.network),
    disk && (marks.push({ ok: !h.disk.low, label: 'Disk' }), disk),
  ].join('');
  renderSetupSummary(marks);
}

/** The folded Connections line: the worst status first, so a problem shows without opening it. */
function renderSetupSummary(marks) {
  const bad = marks.filter((m) => m.ok === false).map((m) => m.label);
  const unchecked = marks.filter((m) => m.ok === null).length;
  const good = marks.filter((m) => m.ok === true).length;
  const [cls, ic, text] = bad.length
    ? ['no', 'x', bad.length > 2 ? `${bad.length} need attention` : `${bad.join(', ')} ${bad.length > 1 ? 'need' : 'needs'} attention`]
    : unchecked
      ? ['wait', 'dash', `${good} working · ${unchecked} unchecked`]
      : ['ok', 'check', `All ${good} working`];
  $('setup-mark').className = `setup-mark ${cls}`;
  $('setup-mark').innerHTML = icon(ic);
  $('setup-sum').textContent = text;
}

/* ---------- Header ---------- */
function renderHeader(run) {
  const runBtn = $('run-now');
  runBtn.disabled = state.running;
  runBtn.classList.toggle('busy', state.running);
  runBtn.querySelector('span').textContent = state.running ? 'Running…' : 'Screenshot';
  $('reset-session').disabled = state.running;
  $('reset-app').disabled = state.running;

  const s = state.schedule;
  $('next-run').textContent =
    s?.enabled && state.nextRun
      ? `Screenshots · ${fmtDate.format(new Date(state.nextRun))}, ${fmtTime.format(new Date(state.nextRun))}`
      : s?.enabled
        ? 'Screenshots on'
        : 'Screenshots off';

  const out = $('run-outcome');
  $('delete-run').hidden = !run || run.status === 'running';
  $('clear-runs').disabled = !state.runs.some((r) => r.status !== 'running');
  if (!run) {
    $('run-title').textContent = 'No runs yet';
    out.className = 'outcome';
    out.textContent = state.config && !(state.config.emapta.ready && state.config.imap.ready && state.config.pushover.ready) ? 'Complete the connections in .env.' : 'Take a screenshot to start.';
    return;
  }
  const d = new Date(run.startedAt);
  $('run-title').textContent = `Run ${run.id} · ${fmtDate.format(d)}, ${fmtTime.format(d)}`;
  const o = outcome(run);
  out.className = `outcome ${o.cls}`;
  const tail = run.status === 'running' ? ` · ${dur(run.startedAt)}` : ` · ${dur(run.startedAt, run.endedAt)}`;
  out.innerHTML = `${run.status === 'delivered' ? icon('check') : run.status === 'failed' ? icon('x') : ''}<span>${esc(o.text)}${tail}</span>`;
}

/* ---------- Main frame ---------- */
function renderFrame(run) {
  const frame = $('frame');
  const media = $('frame-media');
  const cap = $('frame-cap');
  frame.className = 'frame';

  if (!run) {
    media.innerHTML = `<div class="empty"><strong>No runs</strong>Screenshots and clock actions appear here.</div>`;
    cap.innerHTML = '';
    return;
  }

  const override = state.frameOverride && run.steps.find((s) => s.key === state.frameOverride);
  const letter = (key) => LETTERS[run.steps.findIndex((s) => s.key === key)];

  if (override?.shot) {
    media.innerHTML = `<img src="${override.shot}" alt="Step ${esc(override.label)}, run ${run.id}" class="fit">`;
    cap.innerHTML = `<span class="muted">${run.id}${letter(override.key)} · ${esc(override.label)}</span><a href="${override.shot}" target="_blank" rel="noopener">Full size</a><button type="button" data-back>Back</button>`;
    if (override.status === 'failed') frame.classList.add('failed');
    return;
  }

  if (run.status === 'delivered' && run.shot) {
    media.innerHTML = `<img src="${run.shot}" alt="MyEmapta dashboard, run ${run.id}">`;
    frame.classList.add('circled');
    const key = isClock(run) ? 'shift' : 'dashboard';
    cap.innerHTML = `<span>${run.id}${letter(key)} · ${esc(actionTag(run))}</span><a href="${run.shot}" target="_blank" rel="noopener">Full size</a>`;
    return;
  }

  if (run.status === 'running') {
    const active = run.steps.find((s) => s.status === 'active');
    frame.classList.add('dark');
    media.innerHTML = `<div class="exposing"><span class="edge">${active ? `${run.id}${letter(active.key)} · ${esc(active.label)}` : 'Starting'}</span>${esc(active?.detail || '')}</div>`;
    cap.innerHTML = `<span class="muted">Run ${run.id} · ${esc(kind(run))} · ${dur(run.startedAt)}</span>`;
    return;
  }

  const failedStep = run.steps.find((s) => s.status === 'failed');
  const evidence = run.errorShot || failedStep?.shot;
  frame.classList.add('failed');
  media.innerHTML = evidence
    ? `<img src="${evidence}" alt="Screen when run ${run.id} failed" class="fit">`
    : `<div class="empty"><strong>No screenshot</strong>${esc(run.error)}</div>`;
  cap.innerHTML = `<span>${failedStep ? `${run.id}${letter(failedStep.key)} · ${esc(failedStep.label)} · ` : ''}Failed</span>`;
}

/* ---------- Contact strip ---------- */
// Runs saved before the wording was tightened still carry the old step details.
const LEGACY_DETAIL = [
  [/^Session still valid, no login needed$/, 'Session valid'],
  [/^Screenshot only$/, 'Not checked'],
  [/^(Test run|Warm-up|Holiday refresh): not sent$/, 'Not sent'],
  [/^Rehearsal OK · nothing clicked$/, 'Dry run · not pressed'],
  [/^Holidays refreshed$/, 'Holidays updated'],
  [/^\d+ KB$/, ''],
];
const stepDetail = (d) => {
  if (!d) return d;
  for (const [re, to] of LEGACY_DETAIL) if (re.test(d)) return to;
  return d;
};
function renderStrip(run) {
  const strip = $('strip');
  const steps = run?.steps || state.steps.map((s) => ({ ...s, status: 'pending' }));
  strip.innerHTML = steps
    .map((s, i) => {
      const code = run ? `${run.id}${LETTERS[i]}` : LETTERS[i];
      const devKey = `${run?.id}:${s.key}:${s.shot}`;
      const fresh = s.shot && !developed.has(devKey);
      if (s.shot) developed.add(devKey);
      const img = s.shot ? `<img src="${s.shot}" alt="" class="${fresh && run?.status === 'running' ? 'develop' : ''}" loading="lazy">` : '';
      const pressed = state.frameOverride === s.key;
      const thumb = s.shot
        ? `<button class="thumb" type="button" data-frame="${s.key}" aria-pressed="${pressed}" aria-label="Show frame ${code}, ${esc(s.label)}">${img}</button>`
        : `<span class="thumb" aria-hidden="true"></span>`;
      let detail = '';
      const sd = stepDetail(s.detail);
      if (s.status === 'active') detail = `${sd || 'Running'} · ${dur(s.startedAt)}`;
      else if (s.status === 'done') detail = [sd, dur(s.startedAt, s.endedAt)].filter(Boolean).join(' · ');
      else if (s.status === 'failed') detail = sd || 'Failed';
      else if (s.status === 'skipped') detail = sd || 'Skipped';
      else detail = '—';
      return `<li class="cell ${s.status}">
        ${thumb}
        <div class="cell-meta">
          <div class="row"><span class="code">${code}</span><span class="label">${esc(s.label)}</span></div>
          <div class="detail${s.key === 'notify' && s.status === 'done' ? ' ok' : ''}" title="${esc(detail)}">${esc(detail)}</div>
        </div>
      </li>`;
    })
    .join('');
}

function renderLog(run) {
  const wrap = $('log-wrap');
  const detail = run && state.details.get(run.id);
  wrap.hidden = !run;
  $('log').innerHTML = (detail?.log || [])
    .map((l) => `<li><time>${fmtClock.format(new Date(l.at))}</time><span>${esc(l.msg)}</span></li>`)
    .join('') || '<li><span></span><span>No entries.</span></li>';
}

function render() {
  const run = state.runs.find((r) => r.id === state.selected) || null;
  renderShiftBar();
  renderRuns();
  renderSetup();
  renderHeader(run);
  renderFrame(run);
  renderStrip(run);
  renderLog(run);
}

async function loadDetail(id) {
  try {
    state.details.set(id, await api(`/api/runs/${id}`));
    if (id === state.selected) renderLog(state.runs.find((r) => r.id === id));
  } catch {
    /* run may have been pruned */
  }
}

/** Re-read everything (a run started from the command line changed the list). */
async function refresh() {
  try {
    const s = await api('/api/state');
    const newest = s.runs[0]?.id;
    const followNewest = state.selected == null || state.selected === state.runs[0]?.id;
    Object.assign(state, { runs: s.runs, running: s.running, nextRun: s.nextRun, health: s.health });
    renderSetup();
    const keep = state.runs.some((r) => r.id === state.selected);
    const target = followNewest || !keep ? newest ?? null : state.selected;
    if (target === state.selected) {
      if (target != null) await loadDetail(target);
      render();
    } else select(target);
  } catch {
    /* next event will retry */
  }
}

function select(id) {
  state.selected = id;
  state.frameOverride = null;
  render();
  if (id != null) loadDetail(id);
}

/* ---------- Data ---------- */
async function load() {
  const s = await api('/api/state');
  $('sign-out').hidden = !s.signIn;
  Object.assign(state, { runs: s.runs, steps: s.steps, running: s.running, nextRun: s.nextRun, schedule: s.schedule, config: s.config, unlocked: s.clockActionsUnlocked, health: s.health });
  for (const r of s.runs) for (const st of r.steps) if (st.shot) developed.add(`${r.id}:${st.key}:${st.shot}`);
  fillSchedule();
  select(state.runs[0]?.id ?? null);
}

function listen() {
  const es = new EventSource('/api/events');
  // The stream drops on restarts too; it reconnects by itself. If the session has ended, it never
  // will, so ask the server once whether we are still signed in (api() redirects if not).
  es.onerror = () => api('/api/state').catch(() => {});
  es.onmessage = (e) => {
    const { run, running, nextRun, history } = JSON.parse(e.data);
    state.running = running;
    state.nextRun = nextRun;
    if (history) return forget(history.deleted);
    if (document.body.dataset.view === 'calendar' && (!running || e.data.includes('"reload"'))) loadCalendar();
    if (e.data.includes('"reload"')) return refresh();
    if (!run) return render();
    const { log, ...summary } = run;
    const i = state.runs.findIndex((r) => r.id === run.id);
    const isNew = i === -1;
    if (isNew) state.runs.unshift(summary);
    else state.runs[i] = summary;
    state.details.set(run.id, run);
    if (isNew) select(run.id);
    else render();
    if (!running && run.status !== 'running' && run.id === state.selected && log?.length && run.endedAt && Date.now() - new Date(run.endedAt) < 3000) {
      toast(`Run ${run.id} · ${outcome(run).text}`, run.status !== 'delivered');
    }
  };
}

/* ---------- Schedule ---------- */
function fillSchedule() {
  const s = state.schedule;
  if (!s) return;
  $('sch-enabled').checked = s.enabled;
  $('sch-cron').value = s.cron;
  const preset = [...$('sch-preset').options].find((o) => o.value === s.cron);
  $('sch-preset').value = preset ? s.cron : 'custom';
}

$('schedule-toggle').addEventListener('click', () => {
  const form = $('schedule');
  form.hidden = !form.hidden;
  $('schedule-toggle').setAttribute('aria-expanded', String(!form.hidden));
  if (!form.hidden) $('sch-enabled').focus();
});
$('sch-preset').addEventListener('change', (e) => {
  if (e.target.value !== 'custom') $('sch-cron').value = e.target.value;
  else $('sch-cron').focus();
});
$('sch-cron').addEventListener('input', (e) => {
  const preset = [...$('sch-preset').options].find((o) => o.value === e.target.value.trim());
  $('sch-preset').value = preset ? preset.value : 'custom';
});
$('schedule').addEventListener('submit', async (e) => {
  e.preventDefault();
  const msg = $('sch-msg');
  msg.className = 'form-msg';
  msg.textContent = 'Saving…';
  try {
    const out = await api('/api/schedule', {
      method: 'PUT',
      body: JSON.stringify({ enabled: $('sch-enabled').checked, cron: $('sch-cron').value }),
    });
    state.schedule = out.schedule;
    state.nextRun = out.nextRun;
    msg.textContent = out.schedule.enabled ? 'Saved.' : 'Saved. Schedule is off.';
    render();
  } catch (err) {
    msg.className = 'form-msg bad';
    msg.textContent = err.message;
  }
});

/* ---------- Views ---------- */
function setView(view) {
  document.body.dataset.view = view;
  $('calendar-view').hidden = view !== 'calendar';
  for (const t of document.querySelectorAll('.view-tab')) t.setAttribute('aria-pressed', String(t.dataset.view === view));
  if (view === 'calendar') loadCalendar();
  history.replaceState(null, '', view === 'calendar' ? '#calendar' : '#');
}
for (const t of document.querySelectorAll('.view-tab')) t.addEventListener('click', () => setView(t.dataset.view));

/* ---------- Clock calendar ---------- */
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const ymd = (d) => d.toISOString().slice(0, 10);
const addDays = (date, n) => {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return ymd(d);
};
const dow = (date) => new Date(`${date}T00:00:00Z`).getUTCDay();
const fmt12 = (hhmm) => {
  const [h, m] = hhmm.split(':').map(Number);
  return `${((h + 11) % 12) + 1}:${String(m).padStart(2, '0')}${h < 12 ? ' AM' : ' PM'}`;
};
const toMin = (hhmm) => hhmm.split(':').map(Number).reduce((h, m) => h * 60 + m);
const ago = (iso) => {
  const m = Math.round((Date.now() - Date.parse(iso)) / 60000);
  if (m < 2) return 'just now';
  if (m < 90) return `${m} min ago`;
  const h = Math.round(m / 60);
  return h < 36 ? `${h} h ago` : `${Math.round(h / 24)} days ago`;
};
let cal = null;

async function loadCalendar() {
  try {
    cal = await api('/api/calendar');
    renderCalendar();
  } catch (err) {
    toast(`Calendar: ${err.message}`, true);
  }
}

function chipFor(date, which, day) {
  const label = which === 'in' ? 'In' : 'Out';
  const time = fmt12(cal.times[which]);
  const short = time.replace(/ [AP]M$/, ''); // In is morning, Out is afternoon; keep the switch compact
  const r = day.results?.[which];
  const isToday = date === cal.today;
  const past = date < cal.today || (isToday && cal.nowMinutes > toMin(cal.times[which]) + cal.graceMinutes);
  if (r) {
    // A failure before anything was pressed is tried again inside the grace period.
    const retrying = r.status === 'failed' && r.retryAt && !past;
    const retryAt = retrying ? fmtRetry.format(new Date(r.retryAt)).replace(/ [AP]M$/, '') : '';
    const map = {
      running: ['running', `${label} · running`],
      delivered: r.mode === 'live' ? ['done', label] : ['rehearsed', label],
      failed: retrying ? ['failed', 'Retry'] : ['failed', label],
    };
    const [cls, text] = map[r.status] || ['failed', `${label} ?`];
    const why = r.error ? `${r.attempt > 1 ? `Attempt ${r.attempt}: ` : ''}${r.error}${retrying ? ` · Nothing pressed; trying again at ${fmtRetry.format(new Date(r.retryAt))}` : ''}` : '';
    const title = ` title="${esc(why || `Run ${r.runId ?? ''} · ${r.mode === 'live' ? 'Live' : 'Dry run'}`)}"`;
    const mark = cls === 'done' ? icon('check') : cls === 'failed' && !retrying ? icon('x') : '';
    // Same shape as an open chip: what, then when ("Retry 6:52"). Its column says which action.
    const when = retrying ? `<span class="t">${retryAt}</span>` : '';
    return `<button class="chip ${cls}" type="button" disabled${title} ${retrying ? ` aria-label="${esc(`Clock-${which} ${date}: failed, retrying at ${fmtRetry.format(new Date(r.retryAt))}`)}"` : ''}>${mark}<span>${text}</span>${when}</button>`;
  }
  const on = Boolean(day[which]);
  // Today's switch locks once its time and catch-up window have passed: say so, since a locked
  // switch otherwise looks like any past day's.
  let why = '';
  if (past && isToday) {
    const last = toMin(cal.times[which]) + cal.graceMinutes;
    const until = fmt12(`${String(Math.floor(last / 60) % 24).padStart(2, '0')}:${String(last % 60).padStart(2, '0')}`);
    why = `Too late for today: the ${time} clock-${which} can start until ${until} at the latest. Times are set above and apply to every day.`;
  }
  return `<button class="chip" type="button" data-date="${date}" data-which="${which}" aria-pressed="${on}" ${past ? 'disabled' : ''}${why ? ` title="${esc(why)}"` : ''}
    aria-label="Clock-${which} ${date} ${time}${why ? `. ${esc(why)}` : ''}">
    <span>${label}</span><span class="t">${short}</span></button>`;
}

function renderCalendar() {
  if (!cal) return;
  const first = cal.dates[0];
  const last = cal.dates.at(-1);
  const start = addDays(first, -dow(first)); // Sunday on or before today
  const end = addDays(last, 6 - dow(last)); // Saturday on or after the last day
  const holidaysOn = (date) => cal.holidays.filter((h) => h.date === date);
  const cells = [];
  for (let d = start; d <= end; d = addDays(d, 1)) {
    const inWindow = d >= first && d <= last;
    const day = cal.days[d] || { in: false, out: false, results: {} };
    const hols = holidaysOn(d);
    const [, m, dd] = d.split('-');
    const owner = inWindow && cal.autoWeekdays ? (day.manual ? 'Set by hand. Auto-schedule leaves this day alone.' : day.auto ? 'Switched on by auto-schedule.' : '') : '';
    const cls = ['day', inWindow ? '' : 'outside', dow(d) % 6 === 0 ? 'weekend' : '', d === cal.today ? 'today' : '', d < cal.today ? 'past' : '']
      .filter(Boolean)
      .join(' ');
    cells.push(`<li class="${cls}"${owner ? ` title="${owner}"` : ''}>
      <div class="day-head"><span class="day-code">${MONTHS[Number(m) - 1]} ${dd}</span><span class="day-dow">${d === cal.today ? 'Today' : DOW[dow(d)]}</span></div>
      <ul class="day-hols">${hols
        .map((h) => `<li title="${esc(h.type)}"><span class="hol-tag ${h.country.toLowerCase()}">${esc(h.country)}</span><span class="name">${esc(h.name)}</span></li>`)
        .join('')}</ul>
      ${inWindow ? `<div class="day-actions">${chipFor(d, 'in', day)}${chipFor(d, 'out', day)}</div>` : ''}
    </li>`);
  }
  $('cal-grid').innerHTML = cells.join('');

  const n = cal.next;
  $('cal-next').className = 'outcome';
  $('cal-next').textContent = n
    ? `Next · ${n.which === 'in' ? 'Clock-in' : 'Clock-out'} · ${n.date === cal.today ? 'Today' : `${DOW[dow(n.date)]} ${Number(n.date.slice(8))} ${MONTHS[Number(n.date.slice(5, 7)) - 1]}`}, ${fmt12(n.time)}`
    : 'Nothing scheduled';
  setModeTag($('cal-mode'), cal.live);
  const w = cal.nextWeek;
  const wk = `${Number(w.start.slice(8))} ${MONTHS[Number(w.start.slice(5, 7)) - 1]}`;
  const confirm = $('cal-confirm');
  confirm.disabled = w.reviewed;
  confirm.classList.toggle('confirmed', w.reviewed);
  confirm.innerHTML = w.reviewed ? `${icon('check')}<span>Week of ${wk} confirmed</span>` : `<span>Confirm week of ${wk}</span>`;
  if (document.activeElement?.id !== 'cal-in') $('cal-in').value = cal.times.in;
  if (document.activeElement?.id !== 'cal-out') $('cal-out').value = cal.times.out;
  const years = cal.holidayYears.join(', ');
  const crossesYear = cal.dates.at(-1).slice(0, 4) !== cal.dates[0].slice(0, 4) && !cal.holidayYears.includes(cal.dates.at(-1).slice(0, 4));
  $('cal-hol-meta').textContent = cal.holidaysFetchedAt
    ? `Holidays ${years} · Updated ${ago(cal.holidaysFetchedAt)}${crossesYear ? ` · ${cal.dates.at(-1).slice(0, 4)} not yet published` : ''}`
    : 'Holidays not loaded';
  $('cal-hol-meta').title = 'From MyEmapta Knowledge Center. Updates every Monday at 12:00 PM.';

  const auto = $('cal-auto');
  auto.checked = cal.autoWeekdays;
  auto.closest('label').classList.toggle('on', cal.autoWeekdays);
  const note = $('cal-auto-note');
  note.hidden = !cal.autoWeekdays;
  if (cal.autoWeekdays) {
    const waiting = cal.autoWaiting.filter((d) => dow(d) % 6 !== 0);
    note.textContent = waiting.length
      ? `Auto-schedule on · ${waiting.length} weekday${waiting.length === 1 ? '' : 's'} left for you until ${cal.holidaysFetchedAt ? `the ${[...new Set(waiting.map((d) => d.slice(0, 4)))].join(', ')} holiday list is published` : 'holidays are loaded'}`
      : 'Auto-schedule on · Weekdays without a PH or AU holiday. Days you change stay as you set them.';
  }
}

$('cal-grid').addEventListener('click', async (e) => {
  const chip = e.target.closest('.chip[data-date]');
  if (!chip || chip.disabled) return;
  const on = chip.getAttribute('aria-pressed') !== 'true';
  chip.setAttribute('aria-pressed', String(on));
  try {
    cal = await api(`/api/calendar/days/${chip.dataset.date}`, { method: 'PUT', body: JSON.stringify({ [chip.dataset.which]: on }) });
    renderCalendar();
  } catch (err) {
    chip.setAttribute('aria-pressed', String(!on));
    toast(err.message, true);
  }
});

$('cal-confirm').addEventListener('click', async () => {
  try {
    cal = await api('/api/calendar/confirm-week', { method: 'POST' });
    renderCalendar();
    toast('Week confirmed');
  } catch (err) {
    toast(err.message, true);
  }
});

$('cal-weekdays').addEventListener('click', async () => {
  const ok = await confirmAction({
    title: 'Schedule every weekday?',
    body: `Turns on clock-in and clock-out for Monday to Friday over the next two weeks, skipping Philippine holidays. Weekends and holidays are turned off, replacing any days you set by hand.${cal?.autoWeekdays ? ' Every day goes back to auto-schedule.' : ''}`,
    confirm: 'Schedule weekdays',
  });
  if (!ok) return;
  try {
    cal = await api('/api/calendar/preset', { method: 'POST', body: JSON.stringify({ preset: 'weekdays' }) });
    renderCalendar();
    toast('Weekdays selected');
  } catch (err) {
    toast(err.message, true);
  }
});

$('cal-auto').addEventListener('change', async (e) => {
  const on = e.target.checked;
  e.target.disabled = true;
  try {
    cal = await api('/api/calendar/auto', { method: 'PUT', body: JSON.stringify({ on }) });
    renderCalendar();
    toast(on ? (cal.autoChanged ? `Auto-schedule on · ${cal.autoChanged} clock action${cal.autoChanged === 1 ? '' : 's'} added` : 'Auto-schedule on') : 'Auto-schedule off · Scheduled days stay as they are');
  } catch (err) {
    e.target.checked = !on;
    toast(err.message, true);
  } finally {
    e.target.disabled = false;
  }
});

$('cal-clear').addEventListener('click', async () => {
  const ok = await confirmAction({
    title: 'Clear the calendar?',
    body: `Turns off every clock-in and clock-out over the next two weeks. Nothing will be clocked until you schedule days again.${cal?.autoWeekdays ? ' Auto-schedule is switched off too, so the calendar stays empty.' : ''}`,
    confirm: 'Clear calendar',
  });
  if (!ok) return;
  try {
    cal = await api('/api/calendar/preset', { method: 'POST', body: JSON.stringify({ preset: 'clear' }) });
    renderCalendar();
  } catch (err) {
    toast(err.message, true);
  }
});

$('cal-times').addEventListener('submit', async (e) => {
  e.preventDefault();
  const msg = $('cal-times-msg');
  msg.className = 'form-msg';
  try {
    cal = await api('/api/calendar/times', { method: 'PUT', body: JSON.stringify({ in: $('cal-in').value, out: $('cal-out').value }) });
    renderCalendar();
    msg.textContent = 'Saved.';
  } catch (err) {
    msg.className = 'form-msg bad';
    msg.textContent = err.message;
  }
});

$('cal-hol-refresh').addEventListener('click', async () => {
  try {
    await api('/api/holidays/refresh', { method: 'POST' });
    toast('Updating holidays…');
  } catch (err) {
    toast(err.message, true);
  }
});

/* ---------- History ---------- */
function forget(ids) {
  const gone = new Set(ids);
  state.runs = state.runs.filter((r) => !gone.has(r.id));
  for (const id of gone) state.details.delete(id);
  if (gone.has(state.selected)) select(state.runs[0]?.id ?? null);
  else render();
}

$('delete-run').addEventListener('click', async () => {
  const id = state.selected;
  if (id == null) return;
  const ok = await confirmAction({
    title: `Delete run ${id}?`,
    body: 'Its log and screenshots are removed for good.',
    confirm: `Delete run ${id}`,
  });
  if (!ok) return;
  try {
    await api(`/api/runs/${id}`, { method: 'DELETE' });
    forget([id]);
    toast(`Run ${id} deleted`);
  } catch (err) {
    toast(err.message, true);
  }
});

$('clear-runs').addEventListener('click', async () => {
  const n = state.runs.filter((r) => r.status !== 'running').length;
  if (!n) return;
  const ok = await confirmAction({
    title: `Delete all ${n} run${n === 1 ? '' : 's'}?`,
    body: "Every log and screenshot in the history is removed. A run in progress is kept. This can't be undone.",
    confirm: `Delete ${n} run${n === 1 ? '' : 's'}`,
  });
  if (!ok) return;
  try {
    const out = await api('/api/runs', { method: 'DELETE' });
    forget(state.runs.filter((r) => r.status !== 'running').map((r) => r.id));
    toast(`${out.deleted} runs deleted`);
  } catch (err) {
    toast(err.message, true);
  }
});

/* ---------- My Shift ---------- */
/** LIVE: clock actions press the real button. DRY RUN: they never do (ALLOW_CLOCK_ACTIONS not set). */
function setModeTag(el, live) {
  el.className = `mode-tag${live ? ' live' : ''}`;
  el.textContent = live ? 'Live' : 'Dry run';
  el.title = live
    ? 'Clock actions press the real button on MyEmapta.'
    : 'Clock actions find the button but never press it. Set ALLOW_CLOCK_ACTIONS=yes to go live.';
}

function renderShiftBar() {
  $('shift-live').hidden = !state.unlocked;
  setModeTag($('shift-mode'), state.unlocked);
  for (const b of document.querySelectorAll('.shift-bar [data-action]')) b.disabled = state.running;
}

document.querySelector('.shift-bar').addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-action]');
  if (!btn || btn.disabled) return;
  const action = btn.dataset.action;
  const live = btn.hasAttribute('data-live');
  const verb = action === 'clock-in' ? 'Clock in' : 'Clock out';
  if (live) {
    const ok = await confirmAction({
      title: `${verb} on MyEmapta now?`,
      body: `This presses the real ${verb} button and records the time on your attendance. It can't be undone from here.`,
      confirm: `${verb} now`,
      danger: true,
    });
    if (!ok) return;
  }
  try {
    await api('/api/run', { method: 'POST', body: JSON.stringify({ action, live }) });
  } catch (err) {
    toast(err.message, true);
  }
});

/* ---------- Actions ---------- */
$('run-now').addEventListener('click', async () => {
  $('run-now').disabled = true;
  try {
    await api('/api/run', { method: 'POST' });
  } catch (err) {
    toast(err.message, true);
    $('run-now').disabled = state.running;
  }
});

$('reset-session').addEventListener('click', async () => {
  const ok = await confirmAction({
    title: 'Sign out of MyEmapta?',
    body: 'The saved session is cleared. The next run signs in from scratch and waits for a new 2FA code by email.',
    confirm: 'Reset session',
  });
  if (!ok) return;
  try {
    await api('/api/session/reset', { method: 'POST' });
    toast('Session reset');
  } catch (err) {
    toast(err.message, true);
  }
});

$('reset-app').addEventListener('click', async () => {
  const ok = await confirmAction({
    title: 'Reset the whole app?',
    body: "Deletes every run with its logs and screenshots, the calendar and its clock times, the schedule settings, saved holidays and the MyEmapta sign-in. The next run signs in from scratch with a new 2FA code. Your .env settings and the panel password stay. This can't be undone.",
    confirm: 'Reset everything',
    danger: true,
    typeWord: 'RESET',
  });
  if (!ok) return;
  try {
    await api('/api/reset-app', { method: 'POST', body: JSON.stringify({ confirm: 'RESET' }) });
    sessionStorage.setItem('etm-toast', 'App reset. Everything is back to a fresh start.');
    location.reload();
  } catch (err) {
    toast(err.message, true);
  }
});

$('sign-out').addEventListener('click', async () => {
  const ok = await confirmAction({
    title: 'Sign out of the panel?',
    body: 'This browser will need the panel password again. Scheduled clock-ins and clock-outs keep running.',
    confirm: 'Sign out',
  });
  if (!ok) return;
  await fetch('/api/logout', { method: 'POST', headers: { 'Content-Type': 'application/json' } }).catch(() => {});
  location.replace('/login');
});

/* Connections fold: closed by default, remembered in this browser. */
const SETUP_OPEN = 'rail.connections.open';
function setSetupOpen(open) {
  $('setup-toggle').setAttribute('aria-expanded', String(open));
  $('setup-body').hidden = !open;
  try {
    localStorage.setItem(SETUP_OPEN, open ? '1' : '0');
  } catch {
    /* private mode: just not remembered */
  }
}
$('setup-toggle').addEventListener('click', () => setSetupOpen($('setup-toggle').getAttribute('aria-expanded') !== 'true'));
try {
  if (localStorage.getItem(SETUP_OPEN) === '1') setSetupOpen(true);
} catch {
  /* ignore */
}

$('setup').addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-test]');
  if (!btn) return;
  const kind = btn.dataset.test;
  btn.disabled = true;
  btn.textContent = 'Testing…';
  try {
    const out = await api(`/api/test/${kind}`, { method: 'POST' });
    if (out.health) state.health = out.health;
    toast(
      kind === 'imap'
        ? `Mailbox connected · ${out.messages} messages`
        : kind === 'network'
          ? `${out.isTor ? 'Tor active' : 'Not Tor'} · exit ${out.ip}${out.country ? ` · ${regionName(out.country)}` : ''}`
          : kind === 'browser'
          ? `Chrome ${out.version} working · ${(out.ms / 1000).toFixed(1)} s${out.site ? ` · MyEmapta ${out.site.ok ? 'reachable' : `unreachable (${out.site.error || `HTTP ${out.site.status}`})`}` : ''}`
          : 'Test notification sent',
      kind === 'browser' && out.site && !out.site.ok,
    );
  } catch (err) {
    toast(err.message, true);
    if (kind === 'browser' || kind === 'network') state.health = await api('/api/state').then((s) => s.health).catch(() => state.health);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Test';
    if (kind === 'browser' || kind === 'network') renderSetup();
  }
});

$('runs').addEventListener('click', (e) => {
  const item = e.target.closest('[data-id]');
  if (item) select(Number(item.dataset.id));
});

$('strip').addEventListener('click', (e) => {
  const t = e.target.closest('[data-frame]');
  if (!t) return;
  state.frameOverride = state.frameOverride === t.dataset.frame ? null : t.dataset.frame;
  const run = state.runs.find((r) => r.id === state.selected);
  renderFrame(run);
  renderStrip(run);
});

$('frame-cap').addEventListener('click', (e) => {
  if (!e.target.closest('[data-back]')) return;
  state.frameOverride = null;
  const run = state.runs.find((r) => r.id === state.selected);
  renderFrame(run);
  renderStrip(run);
});

// Chrome and disk status change on the server's own schedule; keep the rail current.
setInterval(() => {
  if (document.hidden) return;
  api('/api/state')
    .then((s) => {
      state.health = s.health;
      renderSetup();
    })
    .catch(() => {});
}, 120000);

// Keep elapsed timers honest while a run is live.
setInterval(() => {
  if (!state.running) return;
  const run = state.runs.find((r) => r.id === state.selected);
  if (run?.status === 'running') {
    renderHeader(run);
    renderStrip(run);
    if (!state.frameOverride) renderFrame(run);
  }
}, 1000);

if (location.hash === '#calendar') setView('calendar');
const carried = sessionStorage.getItem('etm-toast');
if (carried) {
  sessionStorage.removeItem('etm-toast');
  setTimeout(() => toast(carried), 300);
}
load().then(listen).catch((err) => toast(`Server unavailable · ${err.message}`, true));
