/* Microsoft sign-ins arrive with email_verified already true, but with a
 * multi-tenant app any Microsoft tenant's admin can put any address on an
 * account ("nOAuth"). So the first time a Microsoft sign-in joins a program,
 * /api/join asks for proof that they own the mailbox: a 6-digit code we
 * emailed, typed back through /api/ms-verify. Once confirmed, msVerified/{uid}
 * holds the email and it is never asked again for that account and address.
 *
 * msVerified/{uid}        { email, at }                       server-only
 * msVerifyPending/{uid}   { email, salt, hash, exp, sentAt,   server-only
 *                           sends, windowStart, fails }
 * Neither is readable or writable by the app; only these functions (Admin
 * SDK) touch them.
 */
const crypto = require('crypto');
const { db } = require('./firebase-admin');

const COLL = 'jj_playbook';
const sha = x => crypto.createHash('sha256').update(String(x)).digest('hex');

const isMicrosoft = tok => !!(tok && tok.firebase && tok.firebase.sign_in_provider === 'microsoft.com');

async function isConfirmed(uid, email) {
  const snap = await db().collection('msVerified').doc(uid).get();
  return snap.exists && String(snap.get('email') || '') === email;
}

/* Signing in with a different address than the one invited.
 *
 * A work account can sign in as an address that is not the one an invite was
 * emailed to (a UPN such as a012345@company.com, while the invite went to
 * first.last@company.com). The invite is for the person who reads the invited
 * mailbox, so that is what we ask them to prove: with ?invite=<secret> the
 * 6-digit code goes to the INVITED address (never to the typed or signed-in
 * one), and typing it back records msVerified/{uid} { email: <signed-in>,
 * via: <invite id> }. /api/inv-join then accepts that one invite for that one
 * account. Reading the invited mailbox is what the link already required, so
 * nothing weaker than before is let through. No list of aliases is kept.
 *
 * inviteFor(secret) -> { id, email } for a Playbook invite that can still be
 * used, else null. The secret is matched by its hash, as /api/inv-join does.
 */
async function inviteFor(secret) {
  if (!/^[A-Za-z0-9_-]{20,80}$/.test(String(secret || ''))) return null;
  const q = await db().collection(COLL).where('tokenHash', '==', sha(secret)).limit(2).get();
  const hits = q.docs.filter(d => d.id.indexOf('inv:') === 0);
  if (hits.length !== 1) return null;
  let inv = null;
  try { inv = JSON.parse(hits[0].get('value')); } catch (e) { return null; }
  if (!inv || typeof inv !== 'object' || !inv.email) return null;
  if (inv.status === 'joined' || inv.status === 'cancelled') return null;
  if (!(inv.expiresAt > Date.now())) return null;
  return { id: hits[0].id, email: String(inv.email).trim().toLowerCase() };
}

// Confirmed for this account AND this invite (the invited mailbox was proved).
async function isConfirmedViaInvite(uid, email, inviteId) {
  const snap = await db().collection('msVerified').doc(uid).get();
  return snap.exists && String(snap.get('email') || '') === email
    && !!inviteId && String(snap.get('via') || '') === inviteId;
}

// m******@usventure.com: enough to recognise, not enough to learn the address.
function maskEmail(e) {
  const [u, d] = String(e || '').split('@');
  return (u ? u.slice(0, 1) + '*'.repeat(Math.max(2, Math.min(u.length - 1, 8))) : '*') + '@' + (d || '');
}

module.exports = { isMicrosoft, isConfirmed, isConfirmedViaInvite, inviteFor, maskEmail };
