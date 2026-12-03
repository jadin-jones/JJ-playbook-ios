/* Join a program.
 *
 * Firestore rules only let someone read a program's data once their email is
 * on the guest list: members/{email}.orgs contains the program code. Members
 * cannot write that list themselves, so this function does it for them —
 * after checking the same things the app has always checked at the door.
 *
 * POST /api/join
 *   Authorization: Bearer <Firebase ID token>
 *   { code }
 *
 * The caller's email comes from the verified token, never from the body.
 * The gate mirrors the app's join():
 *   - no org:CODE              → 404, no program with that code
 *   - rev:CODE:<slug(email)>   → 403, access was ended by the program lead
 *   - a Microsoft sign-in whose mailbox has not been confirmed once through
 *     /api/ms-verify → 403 code 'ms-verify' (see netlify/lib/ms-verify.js)
 *   - allowlist non-empty and the email is not on it → 403
 *   - allowlist empty          → anyone with the code may join
 * On success CODE is added to members/{email}.orgs with arrayUnion, so
 * calling this again is harmless.
 *
 * Env: FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL, FIREBASE_PRIVATE_KEY
 * (see netlify/lib/firebase-admin.js).
 */
const { admin, db, auth, missingEnv, tokenFailure } = require('../lib/firebase-admin');
const { withCors } = require('../lib/http');
const { ADMINS } = require('../lib/admins');
const { isMicrosoft, isConfirmed } = require('../lib/ms-verify');
const { sendMail } = require('../lib/mailer');

const COLL = 'jj_playbook';

const CORS = {
  'Content-Type': 'application/json'
};

// Same helpers as the app, character for character.
const cleanCode = s => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12);
const slug = s => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);

const reply = (statusCode, body) => ({ statusCode, headers: CORS, body: JSON.stringify(body) });

/* The app stores every record as a JSON string in `value`. A doc that exists
   but holds null (a tombstone) reads as absent, as it does in the app. */
async function getVal(id) {
  const snap = await db().collection(COLL).doc(id).get();
  if (!snap.exists) return null;
  const raw = snap.get('value');
  if (typeof raw !== 'string') return null;
  try { return JSON.parse(raw); } catch (e) { return null; }
}

exports.handler = withCors('POST, OPTIONS', 'Content-Type, Authorization', async function (event) {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
  if (event.httpMethod !== 'POST') return reply(405, { error: 'POST only' });

  const missing = missingEnv();
  if (missing.length) return reply(500, { error: 'Server is not configured (' + missing.join(', ') + ')' });

  const h = event.headers || {};
  const m = /^Bearer\s+(.+)$/i.exec(h.authorization || h.Authorization || '');
  if (!m) return reply(401, { error: 'Sign in first' });

  let tok;
  try { tok = await auth().verifyIdToken(m[1], true); }
  catch (e) { const f = tokenFailure(e); return reply(f.status, { error: f.error, code: f.code }); }

  const email = String(tok.email || '').trim().toLowerCase();
  if (!email) return reply(403, { error: 'Your account has no email address' });
  if (tok.email_verified !== true) return reply(403, { error: 'Verify your email address first', code: 'unverified' });

  let body;
  try { body = JSON.parse(event.body || '{}'); }
  catch (e) { return reply(400, { error: 'Bad JSON' }); }

  const code = cleanCode(body.code);
  if (!code) return reply(400, { error: 'Enter your organization code' });

  // Admins read everything through the rules already; nothing to add.
  if (ADMINS.indexOf(email) >= 0) return reply(200, { ok: true, code, admin: true });

  try {
    const [org, revoked] = await Promise.all([
      getVal('org:' + code),
      getVal('rev:' + code + ':' + slug(email))
    ]);
    /* Twin Thieves programs are joined only with their own code through
       /api/tt-join, never by their program id here. */
    if (!org || org.product === 'tt') return reply(404, { error: 'No program found for ' + code, code: 'no-program' });
    const orgName = org.name || code;

    if (revoked) {
      return reply(403, { error: 'Your access to ' + orgName + ' has ended. Ask your program lead to restore it.',
        code: 'revoked' });
    }

    /* Microsoft's own "verified" is not trusted (nOAuth): the first join by a
       Microsoft sign-in needs our emailed 6-digit code confirmed. Checked after
       "revoked", so a revoked person still hears that, and before the
       approved list, so this answer says nothing about who is on it. */
    if (isMicrosoft(tok) && !(await isConfirmed(tok.uid, email))) {
      return reply(403, { error: 'Confirm your email address first: enter the 6-digit code we email to ' + email + '.',
        code: 'ms-verify' });
    }

    /* The app reads `org.allowlist||[]`: empty means the code is the only
       gate. The Studio editor always saves an array of lowercased emails;
       anything else is a damaged record, so fail closed rather than guess. */
    const allow = org.allowlist || [];
    if (!Array.isArray(allow)) {
      return reply(403, { error: 'The approved list for ' + orgName + ' is damaged. Ask your program lead to re-save it.',
        code: 'bad-allowlist' });
    }
    if (allow.length && allow.indexOf(email) < 0) {
      return reply(403, { error: email + ' is not on the list for ' + orgName + '. If your program invited you with your work email, sign out and sign in with that one. Otherwise check with your program lead.',
        code: 'not-listed' });
    }

    /* Already in this program (a relaunch, or just after /api/inv-join)? Then
       no "new join" email: that one is sent once, for the first join. */
    const memSnap = await db().collection('members').doc(email).get();
    const prevOrgs = memSnap.exists ? memSnap.get('orgs') : null;
    const had = Array.isArray(prevOrgs) && prevOrgs.indexOf(code) >= 0;

    await db().collection('members').doc(email).set({
      email,
      orgs: admin.firestore.FieldValue.arrayUnion(code),
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true });

    // Tell the team about a new join. A mail failure never fails the join.
    if (!had) {
      // At most 5 seconds: a slow mail server never holds up the join.
      await Promise.race([ sendMail({ to: 'charlie@jadin-jones.com, noreply@jadin-jones.com',
          subject: 'New Playbook join: ' + email + ' → ' + orgName,
          text: email + ' joined ' + orgName + ' (' + code + ') with a join code.\n' + new Date().toISOString() }),
        new Promise((_,r)=>setTimeout(()=>r(new Error('notify-timeout')),5000)) ]).catch(e=>console.error('join-notify', e && e.message));
    }

    return reply(200, { ok: true, code, orgName });
  } catch (e) {
    console.error('join', code, email, e);
    return reply(500, { error: 'Could not join right now. Try again in a moment.' });
  }
});
