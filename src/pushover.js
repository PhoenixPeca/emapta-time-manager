import { config } from './config.js';

const API = 'https://api.pushover.net/1/messages.json';
const MAX_ATTACHMENT = 5 * 1024 * 1024;
const SEND_ATTEMPTS = 3;
const SEND_TIMEOUT_MS = 20000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * @param {{message:string, title?:string, image?:Buffer, imageType?:string, priority?:number}} opts
 */
export async function sendPushover({ message, title, image, imageType = 'image/jpeg', priority, url, urlTitle }) {
  const p = config.pushover;
  if (!p.token || !p.user) throw new Error('Pushover is not configured (PUSHOVER_TOKEN / PUSHOVER_USER)');
  const fd = new FormData();
  fd.set('token', p.token);
  fd.set('user', p.user);
  fd.set('message', message);
  if (title) fd.set('title', title);
  if (p.device) fd.set('device', p.device);
  if (priority != null) fd.set('priority', String(priority));
  if (url) fd.set('url', url);
  if (urlTitle) fd.set('url_title', urlTitle);
  if (priority === 2) {
    // Emergency: repeat every 60 s until acknowledged, for up to an hour.
    fd.set('retry', '60');
    fd.set('expire', '3600');
  }
  if (image) {
    if (image.length > MAX_ATTACHMENT) throw new Error(`Screenshot is ${(image.length / 1048576).toFixed(1)} MB; Pushover allows 5 MB`);
    const ext = imageType === 'image/png' ? 'png' : 'jpg';
    fd.set('attachment', new Blob([image], { type: imageType }), `emapta-dashboard.${ext}`);
  }
  // A hung connection must never hold a run open: each attempt has a timeout. Network errors,
  // rate limits and Pushover's own 5xx are retried with a short backoff; a 4xx (bad token,
  // bad user key) is final. Pushover deduplicates nothing, so a retry after a lost response may
  // deliver twice; that is preferred to a missing clock-in notice.
  let lastError;
  for (let attempt = 1; attempt <= SEND_ATTEMPTS; attempt++) {
    if (attempt > 1) await sleep(attempt * 3000);
    let res;
    try {
      res = await fetch(API, { method: 'POST', body: fd, signal: AbortSignal.timeout(SEND_TIMEOUT_MS) });
    } catch (e) {
      lastError = new Error(`Pushover could not be reached: ${e.name === 'TimeoutError' ? `no answer in ${SEND_TIMEOUT_MS / 1000}s` : e.message}`);
      continue;
    }
    const body = await res.json().catch(() => ({}));
    if (res.ok && body.status === 1) return { request: body.request };
    lastError = new Error(`Pushover rejected the message: ${(body.errors || [res.statusText || `HTTP ${res.status}`]).join('; ')}`);
    if (res.status !== 429 && res.status < 500) break;
  }
  throw lastError;
}
