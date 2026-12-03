/* Email invites to a Playbook organization, sent from Studio.
 *
 * POST /api/invite   Authorization: Bearer <Firebase ID token of an admin>
 *   { action:'send',    code, emails:[...] }   up to 100
 *   { action:'resend',  code, email }          a fresh link; the old one stops working
 *   { action:'cancel',  code, email }
 *   { action:'preview', code }                 the email as it would look, sample values
 *
 * The Twin Thieves version is /api/tt-invite; this one is for the Playbook
 * only. code is the organization's code (org:CODE), which is also its join
 * code. A Twin Thieves program (product 'tt') or a code with no org: record
 * answers 404 'no-program', before anything is written or sent.
 *
 * The approved list (org:CODE allowlist):
 *   - Not empty: each invited address is added to it, so the join code works
 *     for them too. The invite remembers that it added the address
 *     (addedToAllowlist), and only then does Cancel take it off again; never
 *     when that would leave the list empty, since an empty list opens the
 *     code to everyone.
 *   - Empty (anyone with the code may join): left alone. The invite link
 *     alone lets the person in (/api/inv-join), and the code stays open.
 *   - Damaged (not a list): left alone.
 * The org record is a JSON string, so the list is changed in a transaction
 * that reads the saved record and writes it back with only the list changed.
 * Every reply that may have changed the list carries it (allowlist), so
 * Studio's copy of the org stays current.
 *
 * A removed address (rev:CODE:<slug(email)>) is never invited or restored
 * here: it answers 'removed', and nothing is deleted. Restore them in Studio
 * first. An address already in the org (members/{email}.orgs) answers
 * 'already-a-member'; one with an open, unexpired invite 'already-invited'.
 *
 * Only admins (not through Microsoft) may call it. 30 calls an hour per
 * connection, and 200 invite emails an hour per admin (counted apart from
 * Twin Thieves').
 *
 * Each invite is jj_playbook/inv:<CODE>:<sha256(email) first 32>, holding
 * { email, code, status, sentAt, expiresAt, joinedAt, delivery, sendCount,
 * addedToAllowlist }, plus a top-level tokenHash: the SHA-256 of the link's
 * secret. The secret exists only in the email. The link is
 * <site>/?inv=<secret>&c=<CODE>; /api/inv-join accepts it once, before it
 * expires (linkDays in invite-products.js), and only for the invited address.
 *
 * Sending follows INVITE_SEND_MODE, as /api/tt-invite does:
 *   off  (or unset)  nothing is sent; the invite is recorded, delivery 'off'.
 *   test             sent only to addresses in INVITE_TEST_RECIPIENTS; any
 *                    other is refused, not recorded, and not listed.
 *   on               sent to anyone.
 *
 * Env: FIREBASE_*, INVITE_SEND_MODE, INVITE_TEST_RECIPIENTS, SMTP_USER,
 * SMTP_PASS, MAIL_FROM, URL.
 */
const crypto = require('crypto');
const { db, auth, missingEnv } = require('../lib/firebase-admin');
const { isMicrosoft } = require('../lib/ms-verify');
const { withCors, ownOrigin } = require('../lib/http');
const { ADMINS } = require('../lib/admins');
const { allow, clientIp, HOUR } = require('../lib/rate-limit');
const { render, PRODUCTS } = require('../lib/invite-email');
const { sendMail, missingMailEnv } = require('../lib/mailer');

const COLL = 'jj_playbook';
const PRODUCT = 'playbook';
const MAX_PER_CALL = 100;
const HDR = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
const reply = (statusCode, body) => ({ statusCode, headers: HDR, body: JSON.stringify(body) });

const sha = s => crypto.createHash('sha256').update(String(s)).digest('hex');
const cleanEmail = e => { const s = String(e || '').trim().toLowerCase(); return /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(s) ? s : ''; };
// Same as the app and /api/join, character for character.
const cleanCode = s => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12);
const slug = s => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
const inviteId = (code, email) => 'inv:' + code + ':' + sha(email).slice(0, 32);
function parseVal(snap) {
  if (!snap || !snap.exists) return null;
  const raw = snap.get('value');
  if (typeof raw !== 'string') return null;
  try { const v = JSON.parse(raw); return v && typeof v === 'object' ? v : null; } catch (e) { return null; }
}
function sendMode() {
  const m = String(process.env.INVITE_SEND_MODE || '').trim().toLowerCase();
  return m === 'on' || m === 'test' ? m : 'off';
}
const testList = () => String(process.env.INVITE_TEST_RECIPIENTS || '').split(',').map(cleanEmail).filter(Boolean);
function siteUrl(event) {
  const own = ownOrigin(event);
  if (own) return own;
  const u = String(process.env.URL || '').replace(/\/+$/, '');
  return /^https:\/\/[a-z0-9.-]+$/i.test(u) ? u : '';
}

/* Add email to org:CODE's approved list, but only when that list is already
   a non-empty array without it. Returns true when it was added. Only the
   list changes; the rest of the saved record is written back as read. */
async function addToAllowlist(col, code, email) {
  const ref = col.doc('org:' + code);
  return db().runTransaction(async tx => {
    const org = parseVal(await tx.get(ref));
    if (!org || org.product === 'tt' || !Array.isArray(org.allowlist) || !org.allowlist.length) return false;
    if (org.allowlist.map(x => String(x || '').trim().toLowerCase()).indexOf(email) >= 0) return false;
    tx.set(ref, { value: JSON.stringify(Object.assign({}, org, { allowlist: org.allowlist.concat([email]) })) }, { merge: true });
    return true;
  });
}
/* Take email off the list (Cancel, when the invite added it). Never leaves
   the list empty: that would open the code to everyone. Returns 'removed',
   'kept-last' or 'not-listed'. */
async function removeFromAllowlist(col, code, email) {
  const ref = col.doc('org:' + code);
  return db().runTransaction(async tx => {
    const org = parseVal(await tx.get(ref));
    if (!org || !Array.isArray(org.allowlist)) return 'not-listed';
    const rest = org.allowlist.filter(x => String(x || '').trim().toLowerCase() !== email);
    if (rest.length === org.allowlist.length) return 'not-listed';
    if (!rest.length) return 'kept-last';
    tx.set(ref, { value: JSON.stringify(Object.assign({}, org, { allowlist: rest })) }, { merge: true });
    return 'removed';
  });
}
async function currentAllowlist(col, code) {
  const org = parseVal(await col.doc('org:' + code).get());
  return org && Array.isArray(org.allowlist) ? org.allowlist : [];
}

/* Record (and, if the mode allows, send) one invite. Returns { email, result }. */
async function inviteOne(col, code, org, email, site, uid, mode) {
  const p = PRODUCTS[PRODUCT];
  if (mode === 'test' && testList().indexOf(email) < 0) return { email, result: 'not-a-test-recipient' };
  if (!(await allow('invite-mail', uid, 200, HOUR))) return { email, result: 'rate-limited' };
  const secret = crypto.randomBytes(32).toString('base64url');
  const now = Date.now(), expiresAt = now + p.linkDays * 24 * 60 * 60 * 1000;
  const link = site + '/?inv=' + secret + '&c=' + encodeURIComponent(code);
  const mail = render(PRODUCT, code, { email, link, code, site, expiresAt, org: org.name || code });
  let delivery = 'off';
  if (mode === 'on' || mode === 'test') {
    if (missingMailEnv().length) return { email, result: 'no-mail-setup' };
    try { await sendMail({ to: email, subject: mail.subject, text: mail.text, html: mail.html, replyTo: p.fromEmail, fromName: p.fromName }); delivery = 'sent'; }
    // mailer.js errors never hold the password.
    catch (e) { console.error('invite send', e && e.message); return { email, result: 'send-failed' }; }
  } else {
    console.log('invite (sending off): to', email, '| subject:', mail.subject, '| link not logged');
  }
  const ref = col.doc(inviteId(code, email));
  const prev = parseVal(await ref.get());
  const added = await addToAllowlist(col, code, email);
  await ref.set({ value: JSON.stringify({ email, code, status: 'invited', sentAt: now, expiresAt, joinedAt: null, delivery,
    sendCount: ((prev && prev.sendCount) || 0) + 1, addedToAllowlist: added || !!(prev && prev.addedToAllowlist) }),
    tokenHash: sha(secret) });
  return { email, result: delivery === 'sent' ? 'sent' : 'recorded-not-sent', expiresAt };
}

const isRemoved = async (col, code, email) => !!parseVal(await col.doc('rev:' + code + ':' + slug(email)).get());

exports.handler = withCors('POST, OPTIONS', 'Content-Type, Authorization', async function (event) {
  if (event.httpMethod !== 'POST') return reply(405, { error: 'POST only' });
  const missing = missingEnv();
  if (missing.length) return reply(500, { error: 'Server is not configured (' + missing.join(', ') + ')' });
  if ((event.body || '').length > 20000) return reply(413, { error: 'Too long' });
  if (!(await allow('invite-ip', clientIp(event), 30, HOUR))) return reply(429, { error: 'Too many requests. Try again later.', code: 'wait' });

  const h = event.headers || {};
  const m = /^Bearer\s+(.+)$/i.exec(h.authorization || h.Authorization || '');
  if (!m) return reply(401, { error: 'Sign in first' });
  let tok;
  try { tok = await auth().verifyIdToken(m[1], true); }
  catch (e) { return reply(401, { error: 'Your sign-in has expired. Sign in again.' }); }
  const me = String(tok.email || '').trim().toLowerCase();
  if (tok.email_verified !== true || ADMINS.indexOf(me) < 0 || isMicrosoft(tok)) return reply(403, { error: 'Admins only' });

  let body;
  try { body = JSON.parse(event.body || '{}') || {}; } catch (e) { return reply(400, { error: 'Bad JSON' }); }
  const code = cleanCode(body.code);
  if (!code) return reply(400, { error: 'No organization code' });
  const mode = sendMode(), site = siteUrl(event);
  if (!site) return reply(500, { error: 'Server is not configured (site address)' });
  const col = db().collection(COLL);

  try {
    // A Playbook organization only: never a Twin Thieves program.
    const org = parseVal(await col.doc('org:' + code).get());
    if (!org || org.product === 'tt') return reply(404, { error: 'No Playbook organization ' + code, code: 'no-program' });

    if (body.action === 'preview') {
      const mail = render(PRODUCT, code, { email: 'leader@example.org', link: site + '/?inv=PREVIEW&c=' + code, code, site,
        expiresAt: Date.now() + PRODUCTS[PRODUCT].linkDays * 86400000, org: org.name || code });
      return reply(200, { ok: true, mode, subject: mail.subject, html: mail.html, text: mail.text });
    }

    if (body.action === 'send') {
      const raw = Array.isArray(body.emails) ? body.emails : [];
      if (raw.length > MAX_PER_CALL) return reply(400, { error: 'Up to ' + MAX_PER_CALL + ' addresses at a time' });
      const seen = new Set(), results = [];
      for (const r of raw) {
        const email = cleanEmail(r);
        if (!email) { if (String(r || '').trim()) results.push({ email: String(r).trim().slice(0, 120), result: 'not-an-email' }); continue; }
        if (seen.has(email)) { results.push({ email, result: 'duplicate' }); continue; }
        seen.add(email);
        if (await isRemoved(col, code, email)) { results.push({ email, result: 'removed' }); continue; }
        const mem = await db().collection('members').doc(email).get();
        const orgs = mem.exists ? mem.get('orgs') : null;
        if (Array.isArray(orgs) && orgs.indexOf(code) >= 0) { results.push({ email, result: 'already-a-member' }); continue; }
        const cur = parseVal(await col.doc(inviteId(code, email)).get());
        if (cur && cur.status === 'invited' && cur.expiresAt > Date.now()) { results.push({ email, result: 'already-invited' }); continue; }
        results.push(await inviteOne(col, code, org, email, site, tok.uid, mode));
      }
      return reply(200, { ok: true, mode, results, allowlist: await currentAllowlist(col, code) });
    }

    const email = cleanEmail(body.email);
    if (!email) return reply(400, { error: 'No email' });
    const ref = col.doc(inviteId(code, email));
    const cur = parseVal(await ref.get());
    if (!cur) return reply(404, { error: 'No invite for ' + email });

    if (body.action === 'resend') {
      if (cur.status === 'joined') return reply(409, { error: email + ' has already joined' });
      if (await isRemoved(col, code, email)) return reply(200, { ok: true, mode, results: [{ email, result: 'removed' }] });
      const r = await inviteOne(col, code, org, email, site, tok.uid, mode);
      return reply(200, { ok: true, mode, results: [r], allowlist: await currentAllowlist(col, code) });
    }
    if (body.action === 'cancel') {
      if (cur.status === 'joined') return reply(409, { error: email + ' has already joined' });
      // Off the approved list only if this invite put them on it.
      const off = cur.addedToAllowlist ? await removeFromAllowlist(col, code, email) : 'not-added';
      await ref.set({ value: JSON.stringify(Object.assign({}, cur, { status: 'cancelled',
        addedToAllowlist: off === 'kept-last' })), tokenHash: '' });
      return reply(200, { ok: true, allowlist: off === 'not-added' ? undefined : await currentAllowlist(col, code), list: off });
    }
    return reply(400, { error: 'Unknown action' });
  } catch (e) {
    console.error('invite', e && (e.code || e.name));
    return reply(500, { error: 'Could not do that right now. Try again in a moment.' });
  }
});

module.exports._inviteId = inviteId;
