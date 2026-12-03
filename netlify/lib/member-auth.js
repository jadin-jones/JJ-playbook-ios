/* The verified Playbook caller for the Completed Items functions.
 *
 *   verifiedMember(event) -> { email, uid, orgs } | { refuse: <reply> }
 *   orgs: the codes in members/{email}.orgs (an admin's may be empty).
 *
 * The email is the verified Firebase token's, never the body's. The caller
 * must have a verified email, a Microsoft sign-in a confirmed mailbox (as
 * /api/join: Microsoft's own "verified" is not trusted), and be a Playbook
 * member (members/{email}.orgs not empty) or an admin.
 */
const { db, auth } = require('./firebase-admin');
const { isMicrosoft, isConfirmed } = require('./ms-verify');
const { ADMINS } = require('./admins');

const HDR = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
const reply = (statusCode, body) => ({ statusCode, headers: HDR, body: JSON.stringify(body) });

async function verifiedMember(event) {
  const h = event.headers || {};
  const m = /^Bearer\s+(.+)$/i.exec(h.authorization || h.Authorization || '');
  if (!m) return { refuse: reply(401, { error: 'Sign in first' }) };
  let tok;
  try { tok = await auth().verifyIdToken(m[1], true); }
  catch (e) { return { refuse: reply(401, { error: 'Your sign-in has expired. Sign in again.' }) }; }
  const email = String(tok.email || '').trim().toLowerCase();
  if (!email) return { refuse: reply(403, { error: 'Your account has no email address' }) };
  if (tok.email_verified !== true) return { refuse: reply(403, { error: 'Verify your email address first', code: 'unverified' }) };
  const ms = isMicrosoft(tok);
  if (ms && !(await isConfirmed(tok.uid, email)))
    return { refuse: reply(403, { error: 'Confirm your email address first', code: 'ms-verify' }) };
  const admin = ADMINS.indexOf(email) >= 0 && !ms;
  const mem = await db().collection('members').doc(email).get();
  const raw = mem.exists ? mem.get('orgs') : null;
  const orgs = Array.isArray(raw) ? raw.filter(c => typeof c === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(c)) : [];
  if (!admin && !orgs.length) return { refuse: reply(403, { error: 'Join a program first', code: 'not-member' }) };
  return { email, uid: tok.uid, orgs };
}

module.exports = { verifiedMember, reply };
