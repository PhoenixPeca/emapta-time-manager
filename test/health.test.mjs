import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pruneBrowserFiles, probeBrowser } from '../src/health.js';

function fakeProfile() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'etm-profile-test-'));
  const put = (rel, bytes = 10) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), Buffer.alloc(bytes));
  };
  // The session: must survive any cleanup.
  for (const f of ['Default/Cookies', 'Default/Local Storage/leveldb/000003.log', 'Default/IndexedDB/https_hcm.emapta.com_0.indexeddb.leveldb/CURRENT', 'Default/Session Storage/CURRENT', 'Default/Preferences', 'Local State']) put(f);
  // Caches and crash reports.
  put('Default/Cache/Cache_Data/data_1', 2 * 1048576);
  put('Default/Code Cache/js/index', 1048576);
  put('GraphiteDawnCache/data_0', 1000);
  put('Crashpad/reports/x.dmp', 1000);
  return root;
}
const exists = (root, rel) => fs.existsSync(path.join(root, rel));
const SESSION = ['Default/Cookies', 'Default/Local Storage', 'Default/IndexedDB', 'Default/Session Storage', 'Default/Preferences', 'Local State'];

test('cache cleanup never touches the signed-in session', () => {
  const root = fakeProfile();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'etm-tmp-test-'));
  pruneBrowserFiles({ isRunning: () => false, profileDir: root, limitMB: 1, tmpDir: tmp });
  for (const s of SESSION) assert.ok(exists(root, s), `${s} kept`);
  for (const c of ['Default/Cache', 'Default/Code Cache', 'GraphiteDawnCache', 'Crashpad']) assert.equal(exists(root, c), false, `${c} cleared`);
});

test('under the size limit only crash reports go; nothing at all while a run is using the browser', () => {
  const root = fakeProfile();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'etm-tmp-test-'));
  assert.equal(pruneBrowserFiles({ isRunning: () => true, profileDir: root, limitMB: 1, tmpDir: tmp }), 0);
  assert.ok(exists(root, 'Crashpad') && exists(root, 'Default/Cache'));
  pruneBrowserFiles({ isRunning: () => false, profileDir: root, limitMB: 150, tmpDir: tmp });
  assert.ok(exists(root, 'Default/Cache'), 'cache under the limit kept');
  assert.equal(exists(root, 'Crashpad'), false);
  for (const s of SESSION) assert.ok(exists(root, s));
});

test('stale browser temp folders are removed, fresh ones and unrelated ones kept', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'etm-tmp-test-'));
  for (const n of ['playwright-artifacts-old', 'playwright-artifacts-new', 'something-else']) fs.mkdirSync(path.join(tmp, n));
  const old = (Date.now() - 2 * 86400000) / 1000;
  fs.utimesSync(path.join(tmp, 'playwright-artifacts-old'), old, old);
  fs.utimesSync(path.join(tmp, 'something-else'), old, old);
  pruneBrowserFiles({ isRunning: () => false, profileDir: fakeProfile(), limitMB: 150, tmpDir: tmp });
  assert.deepEqual(fs.readdirSync(tmp).sort(), ['playwright-artifacts-new', 'something-else']);
});

test('the Chrome check starts Chromium, runs JavaScript and paints', { timeout: 120000 }, async () => {
  const r = await probeBrowser({ siteUrl: null });
  assert.equal(r.error, null);
  assert.equal(r.ok, true);
  assert.match(r.version, /^\d+\./);
});
