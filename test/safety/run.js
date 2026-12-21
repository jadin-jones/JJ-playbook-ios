/* Report and Block (netlify/lib/safety.js, and the block check in dm.send)
 * against an in-memory Firestore. No network.   node test/safety/run.js
 */
const path = require('path');
const ROOT = path.join(__dirname, '..', '..');
let bad = 0, n = 0;
const ok = (name, cond, extra) => { n++; if (cond) console.log('PASS', name); else { bad++; console.log('FAIL', name, extra || ''); } };

const docs = {}, mails = [], pushes = [];
let autoId = 0;
const key = (c, id) => c + '/' + id;
const snap = (id, d) => ({ id, exists: !!d, get: k => (d ? d[k] : undefined), data: () => (d ? JSON.parse(JSON.stringify(d)) : undefined) });
const clean = v => { const o = {}; Object.keys(v).forEach(k => { o[k] = v[k] && v[k].__ts ? Date.now() : v[k]; }); return JSON.parse(JSON.stringify(o)); };
const ref = (c, id) => ({ c, id, get: async () => snap(id, docs[key(c, id)]), set: async v => { docs[key(c, id)] = clean(v); } });
const fakeDb = {
  collection: c => ({ doc: id => ref(c, id), add: async v => { const id = 'r' + (++autoId); docs[key(c, id)] = clean(v); return { id }; } }),
  getAll: async (...refs) => refs.map(r => snap(r.id, docs[key(r.c, r.id)])),
  runTransaction: async fn => fn({
    get: r => r.get(),
    set: (r, v) => { docs[key(r.c, r.id)] = clean(v); },
    update: (r, v) => { docs[key(r.c, r.id)] = Object.assign({}, docs[key(r.c, r.id)], clean(v)); }
  })
};
const fakeAdmin = {
  firestore: { FieldValue: { serverTimestamp: () => ({ __ts: 1 }) } },
  messaging: () => ({ sendEachForMulticast: async m => { pushes.push(m); return { successCount: m.tokens.length }; } })
};
let rateOk = true;
const stub = (rel, exp) => { const f = require.resolve(path.join(ROOT, rel)); require.cache[f] = { id: f, filename: f, loaded: true, exports: exp }; };
stub('netlify/lib/firebase-admin.js', { admin: fakeAdmin, db: () => fakeDb });
stub('netlify/lib/rate-limit.js', { allow: async () => rateOk });
let mailFails = false;
stub('netlify/lib/mailer.js', { sendMail: async m => { if (mailFails) throw new Error('smtp down'); mails.push(m); return true; }, missingMailEnv: () => [] });
const safety = require(path.join(ROOT, 'netlify/lib/safety.js'));
const dm = require(path.join(ROOT, 'netlify/lib/dm.js'));
const { ADMINS } = require(path.join(ROOT, 'netlify/lib/admins.js'));

const V = o => ({ value: JSON.stringify(o) });
const reply = (statusCode, body) => ({ statusCode, body });
const ctx = { reply, revokedIn: async () => () => false, siteUrl: 'https://playbook.jadin-jones.com' };
const org = { name: 'Test Group', dmEnabled: true };
const ann = { email: 'ann@a.com', idkey: 'ann-a-com', isAdmin: false, org, own: { name: 'Ann Lee' } };
const bob = { email: 'bob@a.com', idkey: 'bob-a-com', isAdmin: false, org, own: { name: 'Bob Ray' } };
function seed() {
  Object.keys(docs).forEach(k => delete docs[k]); mails.length = 0; pushes.length = 0; autoId = 0; rateOk = true; mailFails = false;
  docs['jj_playbook/resp:T1:ann-a-com'] = Object.assign(V({ name: 'Ann Lee', email: 'ann@a.com' }), { ownerEmail: 'ann@a.com' });
  docs['jj_playbook/resp:T1:bob-a-com'] = Object.assign(V({ name: 'Bob Ray', email: 'bob@a.com' }), { ownerEmail: 'bob@a.com' });
  docs['members/ann@a.com'] = { orgs: ['T1'] };
  docs['members/bob@a.com'] = { orgs: ['T1'] };
  docs['jj_playbook/chat:T1'] = { messages: [
    { id: 'm1', authorIdkey: 'bob-a-com', authorName: 'Bob Ray', body: 'Something rude', createdAt: 1000 },
    { id: 'm2', authorIdkey: 'ann-a-com', authorName: 'Ann Lee', body: 'Hello all', createdAt: 2000 }] };
  docs['dms/T1__ann-a-com__bob-a-com'] = { code: 'T1', idkeys: ['ann-a-com', 'bob-a-com'], participants: ['ann@a.com', 'bob@a.com'],
    names: { 'ann-a-com': 'Ann Lee', 'bob-a-com': 'Bob Ray' }, messages: [{ id: 'abc123def456', from: 'bob-a-com', body: 'Private rude line', createdAt: 3000 }] };
}
const rep = (c, body) => safety.report(c, 'T1', body, ctx);

(async () => {
  seed();
  /* ---- helpers ---- */
  ok('holds finds an idkey', safety.holds([{ id: 'x', name: 'X' }], 'x') && !safety.holds([{ id: 'x' }], 'y') && !safety.holds(null, 'x') && !safety.holds('x', 'x'));
  ok('blockedEither: either direction', safety.blockedEither({ blocked: [{ id: 'b' }] }, 'a', {}, 'b') && safety.blockedEither({}, 'a', { blocked: [{ id: 'a' }] }, 'b') && !safety.blockedEither({}, 'a', {}, 'b'));

  /* ---- report: team chat ---- */
  let r = await rep(ann, { kind: 'chat', msgId: 'm1', reason: 'Rude to me', body: 'client sent body must be ignored' });
  ok('report a chat message: ok', r.statusCode === 200 && !!r.body.id, JSON.stringify(r.body));
  const rec = docs['reports/' + r.body.id];
  ok('report is saved for the admins', !!rec && rec.code === 'T1' && rec.kind === 'chat' && rec.status === 'open');
  ok('report holds the real message, not what the app sent', rec && rec.body === 'Something rude' && rec.authorName === 'Bob Ray');
  ok('report holds who reported and why', rec && rec.reporterEmail === 'ann@a.com' && rec.reason === 'Rude to me');
  ok('every admin is emailed', mails.length === ADMINS.length && ADMINS.every(a => mails.some(m => m.to === a)), JSON.stringify(mails.map(m => m.to)));
  ok('email names the group, author and message', /Test Group/.test(mails[0].text) && /Bob Ray/.test(mails[0].text) && /Something rude/.test(mails[0].text));
  ok('email carries the report id', mails[0].text.indexOf(r.body.id) >= 0);

  r = await rep(ann, { kind: 'chat', msgId: 'm2' });
  ok('reporting your own message: refused', r.statusCode === 400 && r.body.code === 'own');
  r = await rep(ann, { kind: 'chat', msgId: 'nope' });
  ok('a message that does not exist: refused', r.statusCode === 404);
  r = await rep(ann, { kind: 'wall', msgId: 'm1' });
  ok('an unknown kind: refused', r.statusCode === 400);
  r = await rep(ann, { kind: 'chat', msgId: '../x' });
  ok('a bad message id: refused', r.statusCode === 404);
  r = await rep(Object.assign({}, ann, { own: null }), { kind: 'chat', msgId: 'm1' });
  ok('someone not in the group: refused', r.statusCode === 403);
  r = await rep(ann, { kind: 'chat', msgId: 'm1', reason: 'x'.repeat(900) });
  ok('a long reason is cut to 300', r.statusCode === 200 && docs['reports/' + r.body.id].reason.length === 300);

  /* ---- report: direct message ---- */
  r = await rep(ann, { kind: 'dm', id: 'T1__ann-a-com__bob-a-com', msgId: 'abc123def456' });
  ok('report a direct message: ok', r.statusCode === 200 && docs['reports/' + r.body.id].body === 'Private rude line');
  r = await rep({ email: 'eve@a.com', idkey: 'eve-a-com', isAdmin: false, org, own: { name: 'Eve' } }, { kind: 'dm', id: 'T1__ann-a-com__bob-a-com', msgId: 'abc123def456' });
  ok('someone outside the conversation cannot report it', r.statusCode === 404);
  r = await rep(bob, { kind: 'dm', id: 'T1__ann-a-com__bob-a-com', msgId: 'abc123def456' });
  ok('reporting your own direct message: refused', r.statusCode === 400);
  r = await rep(ann, { kind: 'dm', id: 'T2__ann-a-com__bob-a-com', msgId: 'abc123def456' });
  ok('a conversation from another group: refused', r.statusCode === 404);

  /* ---- report: limits and a mail failure ---- */
  rateOk = false;
  r = await rep(ann, { kind: 'chat', msgId: 'm1' });
  ok('too many reports: slowed down', r.statusCode === 429);
  rateOk = true; mailFails = true;
  const before = Object.keys(docs).filter(k => k.indexOf('reports/') === 0).length;
  r = await rep(ann, { kind: 'chat', msgId: 'm1' });
  ok('mail down: the report is still saved and the member is thanked', r.statusCode === 200 && Object.keys(docs).filter(k => k.indexOf('reports/') === 0).length === before + 1);
  mailFails = false;

  /* ---- block: direct messages ---- */
  const annBlocksBob = Object.assign({}, ann, { own: { name: 'Ann Lee', blocked: [{ id: 'bob-a-com', name: 'Bob Ray' }] } });
  r = await dm.send(annBlocksBob, 'T1', { to: 'bob-a-com', body: 'hi' }, ctx);
  ok('you blocked them: you cannot message them', r.statusCode === 403 && r.body.code === 'i-blocked' && /Unblock/.test(r.body.error), JSON.stringify(r.body));
  docs['jj_playbook/resp:T1:bob-a-com'] = Object.assign(V({ name: 'Bob Ray', email: 'bob@a.com', blocked: [{ id: 'ann-a-com', name: 'Ann Lee' }] }), { ownerEmail: 'bob@a.com' });
  r = await dm.send(ann, 'T1', { to: 'bob-a-com', body: 'hi' }, ctx);
  ok('they blocked you: refused without saying so', r.statusCode === 403 && r.body.code === 'blocked' && !/block/i.test(r.body.error.replace('cannot message', '')), JSON.stringify(r.body));
  ok('a blocked message is never saved or pushed', !docs['dms/T1__ann-a-com__bob-a-com'].messages.some(m => m.body === 'hi') && pushes.length === 0);
  docs['jj_playbook/resp:T1:bob-a-com'] = Object.assign(V({ name: 'Bob Ray', email: 'bob@a.com', blocked: [] }), { ownerEmail: 'bob@a.com' });
  r = await dm.send(ann, 'T1', { to: 'bob-a-com', body: 'hi again' }, ctx);
  ok('unblocked: messages go through again', r.statusCode === 200);

  console.log(bad ? ('safety: ' + bad + ' of ' + n + ' checks FAILED') : ('safety: all ' + n + ' checks passed'));
  process.exit(bad ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
