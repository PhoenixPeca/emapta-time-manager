import test from 'node:test';
import assert from 'node:assert/strict';
import { createAuth, createThrottle, readCookie, safeNext, SESSION_DAYS } from '../src/panel-auth.js';

const secret = 'a'.repeat(64);

test('a session token verifies until it expires', () => {
  let t = Date.parse('2026-12-03T00:00:00Z');
  const auth = createAuth('hunter2', { secret, now: () => t });
  const { token, maxAge } = auth.issue();
  assert.equal(maxAge, SESSION_DAYS * 86400);
  assert.ok(auth.verify(token));
  t += (maxAge - 60) * 1000;
  assert.ok(auth.verify(token));
  t += 120 * 1000;
  assert.equal(auth.verify(token), false);
});

test('tokens are refused if tampered with, or after the password or secret changes', () => {
  const auth = createAuth('hunter2', { secret });
  const { token } = auth.issue();
  const [exp, sig] = token.split('.');
  assert.equal(auth.verify(`${Number(exp) + 999999}.${sig}`), false); // extended expiry
  assert.equal(auth.verify(`${exp}.${sig.slice(0, -1)}${sig.at(-1) === 'A' ? 'B' : 'A'}`), false);
  assert.equal(auth.verify(''), false);
  assert.equal(auth.verify('garbage'), false);
  assert.equal(createAuth('changed', { secret }).verify(token), false);
  assert.equal(createAuth('hunter2', { secret: 'b'.repeat(64) }).verify(token), false);
});

test('password check', () => {
  const auth = createAuth('hunter2', { secret });
  assert.ok(auth.checkPassword('hunter2'));
  assert.equal(auth.checkPassword('hunter'), false);
  assert.equal(auth.checkPassword(''), false);
  assert.equal(auth.checkPassword(undefined), false);
  assert.equal(auth.checkPassword({}), false);
});

test('throttle: 5 free tries, then doubling lockouts capped at 15 minutes; success clears', () => {
  let t = 0;
  const th = createThrottle({ now: () => t });
  for (let i = 0; i < 5; i++) th.fail('ip');
  assert.equal(th.wait('ip'), 0);
  th.fail('ip');
  assert.equal(th.wait('ip'), 30);
  t += 30000;
  assert.equal(th.wait('ip'), 0);
  th.fail('ip');
  assert.equal(th.wait('ip'), 60);
  for (let i = 0; i < 20; i++) th.fail('ip');
  assert.equal(th.wait('ip'), 900);
  assert.equal(th.wait('other'), 0);
  th.succeed('ip');
  assert.equal(th.wait('ip'), 0);
});

test('cookie parsing and safe redirects', () => {
  assert.equal(readCookie('a=1; etm_session=x.y; b=2', 'etm_session'), 'x.y');
  assert.equal(readCookie('xetm_session=1', 'etm_session'), '');
  assert.equal(readCookie(undefined, 'etm_session'), '');
  assert.equal(safeNext('/?x=1'), '/?x=1');
  assert.equal(safeNext('//evil.example'), '/');
  assert.equal(safeNext('/\\evil.example'), '/');
  assert.equal(safeNext('https://evil.example'), '/');
  assert.equal(safeNext(undefined), '/');
});
