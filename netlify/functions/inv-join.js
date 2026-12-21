/* Accept an emailed Playbook invite (/api/invite).
 *
 * POST /api/inv-join   Authorization: Bearer <Firebase ID token>
 *   { invite }   the secret from the link <site>/?inv=<secret>&c=<CODE>
 *
 * The app calls this from join(), before /api/join, when the person opened
 * an invite link and is joining that link's organization. /api/join is not
 * changed: after this succeeds, its own checks pass as they always have.
 *
 * The invite is accepted once, before it expires, and only when the
 * signed-in address is the invited one. Then, in this order:
 *   - the invite is marked joined and its token blanked (one transaction,
 *     which also refuses a rev: tombstone and a Twin Thieves or missing org);
 *   - if org:CODE has a non-empty approved list without this address, the
 *     address is added (an admin asked for this person). An empty list
 *     (code-only) is never touched, so the code stays open to everyone;
 *   - CODE is added to members/{email}.orgs (arrayUnion), as /api/join does.
 * It answers { ok, code, orgName }. The app's join() then carries on as for
 * a typed code (name, store, department, the resp: record).
 *
 * Failures answer invite-invalid (404), invite-used, invite-cancelled or
 * invite-expired (410), invite-email (403), revoked (403), no-program (404),
 * or ms-verify (403) for a Microsoft sign-in whose mailbox is not confirmed.
 * The join code in the email still works wherever /api/join allows it.
 *
 * The caller must have a verified email. 60 calls an hour per connection
 * and 20 per account.
 *
 * Env: FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL, FIREBASE_PRIVATE_KEY.
 */
const crypto = require('crypto');
const { admin, db, auth, missingEnv } = require('../lib/firebase-admin');
const { isMicrosoft, isConfirmed, isConfirmedViaInvite } = require('../lib/ms-verify');
const { withCors } = require('../lib/http');
const { allow, clientIp, HOUR } = require('../lib/rate-limit');
const { sendMail } = require('../lib/mailer');

const COLL = 'jj_playbook';
const HDR = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
const reply = (statusCode, body) => ({ statusCode, headers: HDR, body: JSON.stringify(body) });

// Same as the app, /api/join and /api/invite, character for character.
const slug = s => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
const sha = s => crypto.createHash('sha256').update(String(s)).digest('hex');
function parseVal(snap) {
  if (!snap || !snap.exists) return null;
  const raw = snap.get('value');
  if (typeof raw !== 'string') return null;
  try { const v = JSON.parse(raw); return v && typeof v === 'object' ? v : null; } catch (e) { return null; }
}

exports.handler = withCors('POST, OPTIONS', 'Content-Type, Authorization', async function (event) {
  if (event.httpMethod !== 'POST') return reply(405, { error: 'POST only' });
  const missing = missingEnv();
  if (missing.length) return reply(500, { error: 'Server is not configured (' + missing.join(', ') + ')' });
  if ((event.body || '').length > 2000) return reply(413, { error: 'Too long' });
  if (!(await allow('inv-join-ip', clientIp(event), 60, HOUR)))
    return reply(429, { error: 'Too many tries from here. Wait a while and try again.', code: 'wait' });

  const h = event.headers || {};
  const m = /^Bearer\s+(.+)$/i.exec(h.authorization || h.Authorization || '');
  if (!m) return reply(401, { error: 'Sign in first' });
  let tok;
  try { tok = await auth().verifyIdToken(m[1], true); }
  catch (e) { return reply(401, { error: 'Your sign-in has expired. Sign in again.' }); }
  const email = String(tok.email || '').trim().toLowerCase();
  if (!email) return reply(403, { error: 'Your account has no email address' });
  if (tok.email_verified !== true) return reply(403, { error: 'Verify your email address first', code: 'unverified' });
  if (!(await allow('inv-join-uid', tok.uid, 20, HOUR)))
    return reply(429, { error: 'Too many tries. Wait a while and try again.', code: 'wait' });

  let body;
  try { body = JSON.parse(event.body || '{}') || {}; } catch (e) { return reply(400, { error: 'Bad JSON' }); }
  const invite = String(body.invite || '').trim();
  const bad = (code, error) => reply(code === 'invite-email' || code === 'revoked' ? 403 : (code === 'invite-invalid' || code === 'no-program' ? 404 : 410), { error, code });
  if (!/^[A-Za-z0-9_-]{20,80}$/.test(invite)) return bad('invite-invalid', "This invite link isn't valid. Use the join code from the email instead.");

  try {
    if (isMicrosoft(tok) && !(await isConfirmed(tok.uid, email)))
      return reply(403, { error: 'Confirm your email address first: enter the 6-digit code we email to ' + email + '.', code: 'ms-verify' });

    const col = db().collection(COLL);
    const idkey = slug(email);
    const q = await col.where('tokenHash', '==', sha(invite)).limit(2).get();
    // Playbook invites only: a Twin Thieves link (ttinv:) is /api/tt-join's.
    const hits = q.docs.filter(d => d.id.indexOf('inv:') === 0);
    if (hits.length !== 1) return bad('invite-invalid', "This invite link isn't valid any more. Use the join code from the email instead.");
    const iref = col.doc(hits[0].id);
    const viaInvite = isMicrosoft(tok) && await isConfirmedViaInvite(tok.uid, email, hits[0].id);
    const claimed = await db().runTransaction(async tx => {
      const snap = await tx.get(iref);
      const inv = parseVal(snap);
      if (!inv || snap.get('tokenHash') !== sha(invite)) return { code: 'invite-invalid', error: "This invite link isn't valid any more. Use the join code from the email instead." };
      if (inv.status === 'joined') return { code: 'invite-used', error: 'This invite has already been used. Enter your join code to open the Playbook.' };
      if (inv.status === 'cancelled') return { code: 'invite-cancelled', error: 'This invite was cancelled. Ask your program lead for a new one.' };
      if (!(inv.expiresAt > Date.now())) return { code: 'invite-expired', error: 'This invite has expired. Use the join code from the email, or ask for a new invite.' };
      // Another sign-in address is fine once the account has proved it reads
      // the INVITED mailbox for this very invite (see netlify/lib/ms-verify.js).
      if (String(inv.email || '').toLowerCase() !== email && !viaInvite) return { code: 'invite-email', error: 'This invite is for ' + inv.email + '. Sign in with that address, or use the join code from the email.' };
      const code = String(inv.code || '');
      if (!code || hits[0].id.indexOf('inv:' + code + ':') !== 0) return { code: 'invite-invalid', error: "This invite link isn't valid." };
      const org = parseVal(await tx.get(col.doc('org:' + code)));
      if (!org || org.product === 'tt') return { code: 'no-program', error: 'No program found for ' + code };
      if (parseVal(await tx.get(col.doc('rev:' + code + ':' + idkey))))
        return { code: 'revoked', error: 'Your access to ' + (org.name || code) + ' has ended. Ask your program lead to restore it.' };
      tx.set(iref, { value: JSON.stringify(Object.assign({}, inv, { status: 'joined', joinedAt: Date.now() })), tokenHash: '' });
      return { joined: code, orgName: org.name || code };
    });
    if (!claimed.joined) return bad(claimed.code, claimed.error);
    const code = claimed.joined;

    // On a non-empty approved list (code-only orgs are left alone).
    const oref = col.doc('org:' + code);
    await db().runTransaction(async tx => {
      const org = parseVal(await tx.get(oref));
      if (!org || org.product === 'tt' || !Array.isArray(org.allowlist) || !org.allowlist.length) return;
      if (org.allowlist.map(x => String(x || '').trim().toLowerCase()).indexOf(email) >= 0) return;
      tx.set(oref, { value: JSON.stringify(Object.assign({}, org, { allowlist: org.allowlist.concat([email]) })) }, { merge: true });
    });

    await db().collection('members').doc(email).set({
      email,
      orgs: admin.firestore.FieldValue.arrayUnion(code),
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true });

    // Tell the team about a new join. A mail failure never fails the join.
    // At most 5 seconds: a slow mail server never holds up the join.
    await Promise.race([ sendMail({ to: 'charlie@jadin-jones.com, noreply@jadin-jones.com',
        subject: 'New Playbook join: ' + email + ' → ' + claimed.orgName,
        text: email + ' joined ' + claimed.orgName + ' (' + code + ') via email invite.\n' + new Date().toISOString() }),
      new Promise((_,r)=>setTimeout(()=>r(new Error('notify-timeout')),5000)) ]).catch(e=>console.error('join-notify', e && e.message));

    return reply(200, { ok: true, code, orgName: claimed.orgName, invited: true });
  } catch (e) {
    console.error('inv-join', e && (e.code || e.name));
    return reply(500, { error: 'Could not join right now. Try again in a moment.' });
  }
});
