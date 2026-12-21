/* Invites for a work account that signs in as a different address than the one
 * invited (a UPN): /api/ms-verify { send, invite } and /api/inv-join, against
 * an in-memory Firestore. No network.   node test/upn-invite/run.js
 */
const path = require('path');
const crypto = require('crypto');
const ROOT = path.join(__dirname, '..', '..');
let bad = 0, n = 0;
const ok = (name, cond, extra) => { n++; if (cond) console.log('PASS', name); else { bad++; console.log('FAIL', name, extra || ''); } };

const docs = {}, mails = [];
const key = (c, id) => c + '/' + id;
const snap = (c, id) => { const d = docs[key(c, id)]; return { id, exists: !!d, get: k => (d ? d[k] : undefined), data: () => (d ? JSON.parse(JSON.stringify(d)) : undefined) }; };
const clean = v => { const o = {}; Object.keys(v).forEach(k => { o[k] = v[k] && v[k].__ts ? Date.now() : (v[k] && v[k].__union ? v[k].__union : v[k]); }); return JSON.parse(JSON.stringify(o)); };
const merge = (c, id, v, opt) => {
  const next = clean(v), cur = docs[key(c, id)] || {};
  Object.keys(v).forEach(k => { if (v[k] && v[k].__union) next[k] = (cur[k] || []).concat(v[k].__union.filter(x => (cur[k] || []).indexOf(x) < 0)); });
  docs[key(c, id)] = opt && opt.merge ? Object.assign({}, cur, next) : next;
};
const ref = (c, id) => ({ c, id,
  get: async () => snap(c, id),
  set: async (v, opt) => merge(c, id, v, opt),
  delete: async () => { delete docs[key(c, id)]; } });
const fakeDb = {
  collection: c => Object.assign({ doc: id => ref(c, id) }, {
    where: (f, op, val) => ({ limit: () => ({ get: async () => ({ docs: Object.keys(docs).filter(k => k.indexOf(c + '/') === 0 && docs[k][f] === val).map(k => snap(c, k.slice(c.length + 1))) }) }) })
  }),
  runTransaction: async fn => fn({ get: r => r.get(), set: (r, v, o) => merge(r.c, r.id, v, o), update: (r, v) => merge(r.c, r.id, v, { merge: true }) })
};
const fakeAdmin = { firestore: { FieldValue: { serverTimestamp: () => ({ __ts: 1 }), arrayUnion: (...a) => ({ __union: a }) } } };
const tokens = {};
const stub = (rel, exp) => { const f = require.resolve(path.join(ROOT, rel)); require.cache[f] = { id: f, filename: f, loaded: true, exports: exp }; };
stub('netlify/lib/firebase-admin.js', { admin: fakeAdmin, db: () => fakeDb, auth: () => ({ verifyIdToken: async t => { if (!tokens[t]) throw new Error('bad'); return tokens[t]; } }),
  missingEnv: () => [], tokenFailure: () => ({ status: 401, error: 'x', code: 'expired' }) });
stub('netlify/lib/rate-limit.js', { allow: async () => true, clientIp: () => '1.1.1.1', HOUR: 3600000 });
stub('netlify/lib/mailer.js', { sendMail: async m => { mails.push(m); return true; }, missingMailEnv: () => [] });
const msv = require(path.join(ROOT, 'netlify/functions/ms-verify.js')).handler;
const invj = require(path.join(ROOT, 'netlify/functions/inv-join.js')).handler;
const join = require(path.join(ROOT, 'netlify/functions/join.js')).handler;

const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const V = o => ({ value: JSON.stringify(o) });
const call = async (h, tokenName, body) => { const r = await h({ httpMethod: 'POST', headers: { authorization: 'Bearer ' + tokenName }, body: JSON.stringify(body) }); return { status: r.statusCode, body: JSON.parse(r.body) }; };
const ms = (uid, email, provider) => ({ uid, email, email_verified: true, firebase: { sign_in_provider: provider || 'microsoft.com' } });
const lastCode = to => { const m = mails.filter(x => x.to === to).pop(); return m && /(\d{6})/.exec(m.text)[1]; };

const SECRET_A = 'A'.repeat(24), SECRET_B = 'B'.repeat(24);
const seedInvite = (secret, id, email, extra) => { docs['jj_playbook/' + id] = Object.assign(V(Object.assign({ email, code: 'ENERGY26', status: 'invited', expiresAt: Date.now() + 86400000 }, extra || {})), { tokenHash: sha(secret) }); };
const reset = () => { Object.keys(docs).forEach(k => delete docs[k]); mails.length = 0;
  docs['jj_playbook/org:ENERGY26'] = V({ name: 'The Energy Way', allowlist: ['m021947@usventure.com', 'mbalakrishnan@usventure.com'] });
  tokens.upn = ms('u1', 'm021947@usventure.com'); tokens.ext = ms('u2', 'mbalakrishnan@usventure.com'); tokens.other = ms('u3', 'someone@else.com'); tokens.pw = ms('u4', 'm021947@usventure.com', 'password'); };

(async () => {
  // 1. UPN account, invite for the external address: code goes to the invited mailbox.
  reset(); seedInvite(SECRET_A, 'inv:ENERGY26:mbalakrishnan-usventure-com', 'mbalakrishnan@usventure.com');
  let r = await call(msv, 'upn', { action: 'send', invite: SECRET_A });
  ok('send: ok and masked sentTo', r.status === 200 && r.body.sentTo === 'm********@usventure.com', JSON.stringify(r.body));
  ok('send: email goes to the INVITED address only', mails.length === 1 && mails[0].to === 'mbalakrishnan@usventure.com');
  ok('send: nothing goes to the UPN address', !mails.some(m => m.to === 'm021947@usventure.com'));
  ok('send: invited address never shown in full', JSON.stringify(r.body).indexOf('mbalakrishnan') < 0);
  // 2. Before the code: the invite is refused as before.
  r = await call(invj, 'upn', { invite: SECRET_A });
  ok('inv-join before proof: 403 ms-verify', r.status === 403 && r.body.code === 'ms-verify', JSON.stringify(r.body));
  // wrong code
  r = await call(msv, 'upn', { action: 'verify', code: '000000' });
  ok('verify: wrong code refused', r.status === 400 && r.body.code === 'wrong');
  ok('wrong code records nothing', !docs['msVerified/u1']);
  // right code
  r = await call(msv, 'upn', { action: 'verify', code: lastCode('mbalakrishnan@usventure.com') });
  ok('verify: right code confirms', r.status === 200 && r.body.verified === true);
  ok('msVerified is for the signed-in address, via this invite', docs['msVerified/u1'] && docs['msVerified/u1'].email === 'm021947@usventure.com' && docs['msVerified/u1'].via === 'inv:ENERGY26:mbalakrishnan-usventure-com', JSON.stringify(docs['msVerified/u1']));
  // 3. Invite now accepted for the UPN account.
  r = await call(invj, 'upn', { invite: SECRET_A });
  ok('inv-join: UPN account joins by invite', r.status === 200 && r.body.ok && r.body.code === 'ENERGY26', JSON.stringify(r.body));
  ok('member record is under the signed-in address', docs['members/m021947@usventure.com'] && docs['members/m021947@usventure.com'].orgs.indexOf('ENERGY26') >= 0);
  ok('no member record for the external address', !docs['members/mbalakrishnan@usventure.com']);
  ok('invite marked joined', JSON.parse(docs['jj_playbook/inv:ENERGY26:mbalakrishnan-usventure-com'].value).status === 'joined');
  r = await call(invj, 'upn', { invite: SECRET_A });
  ok('invite cannot be used twice', r.status >= 400 && !r.body.ok, JSON.stringify(r.body));

  // 4. Proof for one invite does not open another; another account cannot reuse it.
  reset(); seedInvite(SECRET_A, 'inv:ENERGY26:mbalakrishnan-usventure-com', 'mbalakrishnan@usventure.com');
  seedInvite(SECRET_B, 'inv:ENERGY26:other-person-usventure-com', 'other.person@usventure.com');
  await call(msv, 'upn', { action: 'send', invite: SECRET_A });
  await call(msv, 'upn', { action: 'verify', code: lastCode('mbalakrishnan@usventure.com') });
  r = await call(invj, 'upn', { invite: SECRET_B });
  ok('proof for invite A does not open invite B', r.status === 403 && r.body.code === 'invite-email', JSON.stringify(r.body));
  tokens.upn2 = ms('u1', 'someone.else@usventure.com');  // same uid, different address
  r = await call(invj, 'upn2', { invite: SECRET_A });
  ok('proof does not carry to another address on the account', r.status === 403 && r.body.code !== undefined && !r.body.ok, JSON.stringify(r.body));
  r = await call(invj, 'other', { invite: SECRET_A });
  ok('a stranger without the code is refused', r.status === 403 && r.body.code === 'ms-verify', JSON.stringify(r.body));

  // 5. Bad, used, expired or cancelled invites: code goes to the account's own address.
  for (const [label, extra, sec] of [['used', { status: 'joined' }, 'C'.repeat(24)], ['cancelled', { status: 'cancelled' }, 'D'.repeat(24)], ['expired', { expiresAt: Date.now() - 1000 }, 'E'.repeat(24)]]) {
    reset(); seedInvite(sec, 'inv:ENERGY26:mbalakrishnan-usventure-com', 'mbalakrishnan@usventure.com', extra);
    r = await call(msv, 'upn', { action: 'send', invite: sec });
    ok('send with ' + label + ' invite: own address, no sentTo', r.status === 200 && mails.length === 1 && mails[0].to === 'm021947@usventure.com' && !r.body.sentTo, JSON.stringify(r.body));
  }
  reset(); r = await call(msv, 'upn', { action: 'send', invite: 'not-a-real-secret-at-all!!' });
  ok('send with a junk invite: own address', r.status === 200 && mails[0].to === 'm021947@usventure.com' && !r.body.sentTo);
  reset(); r = await call(msv, 'upn', { action: 'send', invite: 'Z'.repeat(24) });
  ok('send with an unknown invite: own address', r.status === 200 && mails[0].to === 'm021947@usventure.com' && !r.body.sentTo);

  // 6. Same address as the invite: ordinary behaviour.
  reset(); seedInvite(SECRET_A, 'inv:ENERGY26:mbalakrishnan-usventure-com', 'mbalakrishnan@usventure.com');
  r = await call(msv, 'ext', { action: 'send', invite: SECRET_A });
  ok('same address: code to own address, no sentTo', r.status === 200 && mails[0].to === 'mbalakrishnan@usventure.com' && !r.body.sentTo);
  await call(msv, 'ext', { action: 'verify', code: lastCode('mbalakrishnan@usventure.com') });
  ok('same address: no via recorded', docs['msVerified/u2'] && !docs['msVerified/u2'].via);
  r = await call(invj, 'ext', { invite: SECRET_A });
  ok('same address: invite works as before', r.status === 200 && r.body.ok);

  // 7. Already confirmed for the UPN's own address, then opens an invite for the external one.
  reset(); seedInvite(SECRET_A, 'inv:ENERGY26:mbalakrishnan-usventure-com', 'mbalakrishnan@usventure.com');
  docs['msVerified/u1'] = { email: 'm021947@usventure.com', at: 1 };
  r = await call(invj, 'upn', { invite: SECRET_A });
  ok('confirmed UPN, no proof: invite refused (invite-email)', r.status === 403 && r.body.code === 'invite-email', JSON.stringify(r.body));
  r = await call(msv, 'upn', { action: 'status' });
  ok('confirmed: status still verified', r.body.verified === true);
  r = await call(msv, 'upn', { action: 'send', invite: SECRET_A });
  ok('confirmed UPN: send still goes to the invited mailbox', r.status === 200 && mails[0].to === 'mbalakrishnan@usventure.com' && r.body.sentTo, JSON.stringify(r.body));
  r = await call(msv, 'upn', { action: 'verify', code: lastCode('mbalakrishnan@usventure.com') });
  ok('confirmed UPN: code verifies', r.body.verified === true && docs['msVerified/u1'].via === 'inv:ENERGY26:mbalakrishnan-usventure-com');
  r = await call(invj, 'upn', { invite: SECRET_A });
  ok('confirmed UPN: invite then works', r.status === 200 && r.body.ok, JSON.stringify(r.body));
  // verify without a pending invite proof must not fabricate one
  reset(); docs['msVerified/u1'] = { email: 'm021947@usventure.com', at: 1 };
  r = await call(msv, 'upn', { action: 'verify', code: '123456' });
  ok('confirmed, nothing pending: verify does not add via', r.body.verified === true && !docs['msVerified/u1'].via);

  // 8. Non-Microsoft sign-in is still refused; and the invited address is added to allowlist behaviour.
  reset(); r = await call(msv, 'pw', { action: 'send', invite: SECRET_A });
  ok('non-Microsoft refused', r.status === 400 && r.body.code === 'not-microsoft');
  reset(); seedInvite(SECRET_A, 'inv:ENERGY26:mbalakrishnan-usventure-com', 'mbalakrishnan@usventure.com');
  docs['jj_playbook/org:ENERGY26'] = V({ name: 'The Energy Way', allowlist: ['someone.else@usventure.com'] });
  await call(msv, 'upn', { action: 'send', invite: SECRET_A }); await call(msv, 'upn', { action: 'verify', code: lastCode('mbalakrishnan@usventure.com') });
  r = await call(invj, 'upn', { invite: SECRET_A });
  ok('allowlist gains the signed-in address', r.status === 200 && JSON.parse(docs['jj_playbook/org:ENERGY26'].value).allowlist.indexOf('m021947@usventure.com') >= 0);
  // 9. The typed join code path still works for an approved UPN once confirmed.
  reset(); docs['msVerified/u1'] = { email: 'm021947@usventure.com', at: 1 };
  r = await call(join, 'upn', { code: 'ENERGY26' });
  ok('join code still works for an approved, confirmed UPN', r.status === 200 && r.body.ok, JSON.stringify(r.body));
  console.log('\n' + (n - bad) + '/' + n + ' passed');
  process.exit(bad ? 1 : 0);
})().catch(e => { console.error('ERROR', e); process.exit(1); });
