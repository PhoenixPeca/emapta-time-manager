const $ = (id) => document.getElementById(id);
const form = $('login');
const field = $('password');
const submit = $('login-submit');
const msg = $('login-msg');

// Where to go after signing in: the page that sent you here, with its #view.
const next = (new URLSearchParams(location.search).get('next') || '/') + location.hash;

let lockTimer = null;
function lockFor(seconds) {
  clearInterval(lockTimer);
  let left = seconds;
  const tick = () => {
    if (left <= 0) {
      clearInterval(lockTimer);
      submit.disabled = false;
      submit.textContent = 'Sign in';
      msg.textContent = '';
      field.focus();
      return;
    }
    submit.disabled = true;
    submit.textContent = `Try again in ${left < 60 ? `${left} s` : `${Math.ceil(left / 60)} min`}`;
    left -= 1;
  };
  tick();
  lockTimer = setInterval(tick, 1000);
}

function fail(text) {
  msg.textContent = text;
  field.setAttribute('aria-invalid', 'true');
  field.select();
  field.focus();
}

field.addEventListener('input', () => {
  field.removeAttribute('aria-invalid');
  if (!submit.disabled) msg.textContent = '';
});

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (submit.disabled) return;
  if (!field.value) return fail('Enter the panel password.');
  submit.disabled = true;
  submit.textContent = 'Signing in…';
  msg.textContent = '';
  try {
    const res = await fetch('/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: field.value, next }),
    });
    const body = await res.json().catch(() => ({}));
    if (res.ok) {
      submit.textContent = 'Signed in';
      location.replace(body.next ? body.next + (body.next.includes('#') ? '' : location.hash) : '/');
      return;
    }
    submit.disabled = false;
    submit.textContent = 'Sign in';
    fail(body.error || `Sign-in failed (${res.status}).`);
    if (res.status === 429 && body.wait) lockFor(body.wait);
  } catch {
    submit.disabled = false;
    submit.textContent = 'Sign in';
    fail("Can't reach the panel. Check that the server is running.");
  }
});
