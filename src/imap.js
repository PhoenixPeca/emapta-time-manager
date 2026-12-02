import { ImapFlow } from 'imapflow';
import { simpleParser } from 'mailparser';
import { config } from './config.js';

function client() {
  const c = config.imap;
  return new ImapFlow({
    host: c.host,
    port: c.port,
    secure: c.secure,
    auth: { user: c.user, pass: c.pass },
    logger: false,
    tls: { rejectUnauthorized: c.rejectUnauthorized },
    // A mail server that stops answering must fail the wait, not hang it.
    connectionTimeout: 30000,
    greetingTimeout: 15000,
    socketTimeout: 60000,
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Mailbox position before the code is requested, so older codes are never reused. */
export async function mailboxCursor() {
  const imap = client();
  await imap.connect();
  try {
    const box = await imap.mailboxOpen(config.imap.mailbox, { readOnly: true });
    return { uidNext: box.uidNext, at: Date.now() };
  } finally {
    await imap.logout().catch(() => {});
  }
}

export function extractCode(text) {
  if (!text) return null;
  if (config.imap.codeRegex) {
    const m = text.match(new RegExp(config.imap.codeRegex, 'i'));
    return m ? (m[1] || m[0]).replace(/\D/g, '') : null;
  }
  // Links carry numbers (Emapta's logo URL contains a year), so drop them before looking.
  const clean = text.replace(/\[?https?:\/\/\S+\]?/g, ' ');
  // Six digits after wording like "OTP ... is:", possibly written as two groups ("123 456").
  const near = clean.match(/(?:one[- ]time password|otp|passcode|code)[^0-9]{0,80}?\b(\d{3})[\s-]?(\d{3})\b/i);
  if (near) return near[1] + near[2];
  const six = clean.match(/\b(\d{3})[\s-]?(\d{3})\b/);
  return six ? six[1] + six[2] : null;
}

const htmlToText = (html) =>
  html.replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ');

/**
 * Poll the mailbox for a new message matching the Emapta filter and return its code.
 * @param {{uidNext:number, at:number}} cursor
 * @param {(msg:string)=>void} [onNote]
 * @param {(() => Promise<void>)|null} [onStall]  called when nothing has arrived for a while
 * @param {() => boolean} [isAborted]  checked every poll; a stopped run ends the wait at once
 */
export async function waitForCode(cursor, onNote = () => {}, onStall = null, isAborted = () => false) {
  const c = config.imap;
  const deadline = Date.now() + c.timeoutMs;
  const match = c.match.toLowerCase();
  const seen = new Set();
  const imap = client();
  await imap.connect();
  try {
    let polls = 0;
    let lastStall = Date.now();
    while (Date.now() < deadline) {
      if (isAborted()) throw new Error('Stopped while waiting for the code email');
      await imap.mailboxOpen(c.mailbox, { readOnly: true });
      const uids = (await imap.search({ uid: `${cursor.uidNext}:*` }, { uid: true })) || [];
      // Newest first: each "resend" (or page reload) on Emapta's side mails a fresh code.
      let newest = null;
      for (const uid of [...uids].sort((a, b) => b - a)) {
        if (uid < cursor.uidNext || seen.has(uid)) continue;
        seen.add(uid);
        const msg = await imap.fetchOne(String(uid), { source: true, envelope: true }, { uid: true });
        if (!msg?.source) continue;
        const mail = await simpleParser(msg.source);
        const from = (mail.from?.text || '').toLowerCase();
        const subject = mail.subject || '';
        if (match && !from.includes(match) && !subject.toLowerCase().includes(match)) continue;
        // Readable HTML text first: the plain-text part starts with tracking links.
        const body = `${subject}\n${mail.html ? htmlToText(mail.html) : ''}\n${mail.text || ''}`;
        const code = extractCode(body);
        if (code) {
          newest = { code, uid, subject, from: mail.from?.text || '', receivedAt: mail.date?.toISOString() };
          break;
        }
        onNote(`Found "${subject}" but no code in it`);
      }
      if (newest) return newest;
      polls += 1;
      // No new email after a while: let the caller ask Emapta to resend.
      if (onStall && Date.now() - lastStall > c.resendAfterMs) {
        lastStall = Date.now();
        await onStall().catch((e) => onNote(`Resend failed: ${e.message}`));
      }
      if (polls % 5 === 0) onNote(`Still waiting for the code email (${Math.round((deadline - Date.now()) / 1000)}s left)`);
      await sleep(c.pollMs);
    }
    throw new Error(`No code email arrived within ${Math.round(c.timeoutMs / 1000)}s`);
  } finally {
    await imap.logout().catch(() => {});
  }
}

export async function testImap() {
  const imap = client();
  await imap.connect();
  try {
    const box = await imap.mailboxOpen(config.imap.mailbox, { readOnly: true });
    return { mailbox: box.path, messages: box.exists };
  } finally {
    await imap.logout().catch(() => {});
  }
}
