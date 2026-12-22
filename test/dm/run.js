/* Direct messages (netlify/lib/dm.js) against an in-memory Firestore: who may
 * send, both people's on/off switch, the group switch, the email throttle and
 * delete. No network.   node test/dm/run.js
 */
const path = require('path');
const ROOT = path.join(__dirname, '..', '..');
let bad = 0, n = 0;
const ok = (name, cond, extra) => { n++; if (cond) console.log('PASS', name); else { bad++; console.log('FAIL', name, extra || ''); } };

/* ---- fakes ---- */
const docs = {}, pushes = [], mails = [];
const key = (c, id) => c + '/' + id;
const snap = (id, d) => ({ id, exists: !!d, get: k => (d ? d[k] : undefined), data: () => (d ? JSON.parse(JSON.stringify(d)) : undefined) });
const ref = (c, id) => ({ c, id, get: async () => snap(id, docs[key(c, id)]), set: async (v, opt) => {
    if (opt && opt.merge) {
      const cur = docs[key(c, id)] || {}, add = clean(v), out = Object.assign({}, cur);
      Object.keys(add).forEach(k => { out[k] = (add[k] && typeof add[k] === 'object' && !Array.isArray(add[k]) && cur[k] && typeof cur[k] === 'object') ? Object.assign({}, cur[k], add[k]) : add[k]; });
      docs[key(c, id)] = out;
    } else docs[key(c, id)] = clean(v);
  } });
const clean = v => { const o = {}; Object.keys(v).forEach(k => { o[k] = v[k] && v[k].__ts ? Date.now() : v[k]; }); return JSON.parse(JSON.stringify(o)); };
const where = (c, f, op, v) => ({ get: async () => ({ docs: Object.keys(docs).filter(k => k.indexOf(c + '/') === 0)
  .map(k => ({ id: k.slice(c.length + 1), d: docs[k] }))
  .filter(x => op === 'array-contains' ? (x.d[f] || []).indexOf(v) >= 0 : x.d[f] === v)
  .map(x => ({ id: x.id, data: () => JSON.parse(JSON.stringify(x.d)) })) }) });
const fakeDb = {
  collection: c => ({ doc: id => ref(c, id), where: (f, op, v) => where(c, f, op, v) }),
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
stub('netlify/lib/mailer.js', { sendMail: async m => { mails.push(m); return true; }, missingMailEnv: () => [] });
const dm = require(path.join(ROOT, 'netlify/lib/dm.js'));

const V = o => ({ value: JSON.stringify(o) });
const reply = (statusCode, body) => ({ statusCode, body });
const ctx = { reply, revokedIn: async () => (k) => k === 'gone-a-com', siteUrl: 'https://dev.playbook.jadin-jones.com' };
function seed() {
  Object.keys(docs).forEach(k => delete docs[k]);
  docs['jj_playbook/resp:T1:ann-a-com'] = Object.assign(V({ name: 'Ann Lee', email: 'ann@a.com' }), { ownerEmail: 'ann@a.com' });
  docs['jj_playbook/resp:T1:bob-a-com'] = Object.assign(V({ name: 'Bob Ray', email: 'bob@a.com' }), { ownerEmail: 'bob@a.com' });
  docs['jj_playbook/resp:T1:gone-a-com'] = Object.assign(V({ name: 'Gone', email: 'gone@a.com' }), { ownerEmail: 'gone@a.com' });
  docs['jj_playbook/resp:T1:left-a-com'] = Object.assign(V({ name: 'Left', email: 'left@a.com' }), { ownerEmail: 'left@a.com' });
  docs['jj_playbook/push:T1:bob-a-com'] = V({ token: 'bob-token' });
  docs['members/ann@a.com'] = { orgs: ['T1'] };
  docs['members/bob@a.com'] = { orgs: ['T1'] };
  docs['members/gone@a.com'] = { orgs: ['T1'] };
  docs['members/left@a.com'] = { orgs: ['T2'] };
}
const org = { name: 'Test Group', dmEnabled: true };
const ann = { email: 'ann@a.com', idkey: 'ann-a-com', isAdmin: false, org, own: { name: 'Ann Lee' } };
const bob = { email: 'bob@a.com', idkey: 'bob-a-com', isAdmin: false, org, own: { name: 'Bob Ray' } };
const send = (c, body) => dm.send(c, 'T1', body, ctx);
const conv = () => docs['dms/T1__ann-a-com__bob-a-com'];

(async () => {
  seed();
  let r = await send(ann, { to: 'bob-a-com', body: 'Secret plan for Q1' });
  ok('member sends a direct message', r.statusCode === 200 && r.body.id === 'T1__ann-a-com__bob-a-com', JSON.stringify(r.body));
  const c = conv();
  ok('conversation holds both emails as participants', c && c.participants.join() === 'ann@a.com,bob@a.com');
  ok('conversation holds the message', c && c.messages.length === 1 && c.messages[0].body === 'Secret plan for Q1' && c.messages[0].from === 'ann-a-com');
  ok('conversation knows its group', c && c.code === 'T1');
  ok('recipient gets a push', pushes.length === 1 && pushes[0].tokens[0] === 'bob-token' && /Ann sent you a message/.test(pushes[0].notification.title));
  ok('push opens the conversation', pushes.length === 1 && pushes[0].data.go === 'dm:T1:ann-a-com');
  ok('recipient gets an email', mails.length === 1 && mails[0].to === 'bob@a.com');
  ok('email says who sent it', mails.length === 1 && mails[0].subject === 'Ann Lee sent you a direct message');
  ok('email never holds the message itself', mails.length === 1 && mails[0].text.indexOf('Secret plan') < 0 && mails[0].html.indexOf('Secret plan') < 0);
  ok('email links to the conversation on this site', mails.length === 1 && mails[0].text.indexOf('https://dev.playbook.jadin-jones.com/?go=dm%3AT1%3Aann-a-com') >= 0);

  r = await send(ann, { to: 'bob-a-com', body: 'Second one' });
  ok('second message within 30 minutes: sent', r.statusCode === 200 && conv().messages.length === 2);
  ok('second message within 30 minutes: no second email', mails.length === 1);
  ok('second message within 30 minutes: still a push', pushes.length === 2);
  r = await send(bob, { to: 'ann-a-com', body: 'Hey Ann' });
  ok('reply goes into the same conversation', r.body.id === 'T1__ann-a-com__bob-a-com' && conv().messages.length === 3);
  ok('reply emails the other person (their first email)', mails.length === 2 && mails[1].to === 'ann@a.com');
  const d = conv(); d.mailedAt['bob-a-com'] = Date.now() - 31 * 60000;
  await send(ann, { to: 'bob-a-com', body: 'After a break' });
  ok('after 30 quiet minutes the recipient is emailed again', mails.length === 3 && mails[2].to === 'bob@a.com');

  docs['dmprefs/bob@a.com'] = { off: true };
  r = await send(ann, { to: 'bob-a-com', body: 'x' });
  ok('recipient switched off: refused', r.statusCode === 403 && r.body.code === 'them-off' && /Bob has turned off/.test(r.body.error));
  r = await send(bob, { to: 'ann-a-com', body: 'x' });
  ok('sender switched off: refused', r.statusCode === 403 && r.body.code === 'me-off');
  delete docs['dmprefs/bob@a.com'];
  docs['dmprefs/bob@a.com'] = { off: false };
  r = await send(ann, { to: 'bob-a-com', body: 'back on' });
  ok('switched back on: allowed', r.statusCode === 200);

  r = await dm.send(Object.assign({}, ann, { org: { dmEnabled: false } }), 'T1', { to: 'bob-a-com', body: 'x' }, ctx);
  ok('group with direct messages off: refused', r.statusCode === 403 && r.body.code === 'dm-disabled');
  r = await dm.send(Object.assign({}, ann, { org: {} }), 'T1', { to: 'bob-a-com', body: 'x' }, ctx);
  ok('group never switched on: refused', r.statusCode === 403);
  r = await send(ann, { to: 'ann-a-com', body: 'x' });
  ok('messaging yourself: refused', r.statusCode === 400);
  r = await send(ann, { to: 'nobody-a-com', body: 'x' });
  ok('someone not in the group: refused', r.statusCode === 404);
  r = await send(ann, { to: 'gone-a-com', body: 'x' });
  ok('someone removed from the group: refused', r.statusCode === 404);
  r = await send(ann, { to: 'left-a-com', body: 'x' });
  ok('someone whose access to this group ended: refused', r.statusCode === 404);
  r = await send(ann, { to: 'sample-x', body: 'x' });
  ok('a sample record: refused', r.statusCode === 400);
  r = await send(ann, { to: 'bob-a-com', body: '   ' });
  ok('empty message: refused', r.statusCode === 400);
  r = await send(ann, { to: 'bob-a-com', body: 'x'.repeat(2001) });
  ok('over 2000 characters: refused', r.statusCode === 400);
  r = await send(ann, { to: 'bob-a-com', imageUrl: 'javascript:alert(1)' });
  ok('a photo that is not an image: refused', r.statusCode === 400);
  r = await send(ann, { to: 'bob-a-com', imageUrl: 'data:image/jpeg;base64,' + 'A'.repeat(230000) });
  ok('a photo over the size cap: refused', r.statusCode === 400);
  r = await send(ann, { to: 'bob-a-com', imageUrl: 'data:image/jpeg;base64,QUJD' });
  ok('a small photo: sent', r.statusCode === 200);
  r = await dm.send(Object.assign({}, ann, { own: null }), 'T1', { to: 'bob-a-com', body: 'x' }, ctx);
  ok('caller with no record in the group: refused', r.statusCode === 403);
  r = await dm.send({ email: 'charlie@jadin-jones.com', idkey: 'charlie-jadin-jones-com', isAdmin: true, org, own: null }, 'T1', { to: 'bob-a-com', body: 'From the team' }, ctx);
  ok('admin with no record in the group may message a member', r.statusCode === 200 && docs['dms/T1__bob-a-com__charlie-jadin-jones-com'].names['charlie-jadin-jones-com'] === 'Jadin | Jones Team');
  rateOk = false;
  r = await send(ann, { to: 'bob-a-com', body: 'x' });
  ok('over the hourly limit: refused', r.statusCode === 429);
  rateOk = true;

  const mine = conv().messages.find(m => m.from === 'ann-a-com');
  const theirs = conv().messages.find(m => m.from === 'bob-a-com');
  r = await dm.remove(ann, 'T1', { id: 'T1__ann-a-com__bob-a-com', msgId: theirs.id }, ctx);
  ok('deleting someone else\'s message: refused', r.statusCode === 403);
  r = await dm.remove(ann, 'T1', { id: 'T2__ann-a-com__bob-a-com', msgId: mine.id }, ctx);
  ok('deleting with another group\'s code: refused', r.statusCode === 400);
  r = await dm.remove(ann, 'T1', { id: 'T1__ann-a-com__bob-a-com', msgId: mine.id }, ctx);
  ok('deleting your own message', r.statusCode === 200 && !conv().messages.some(m => m.id === mine.id));
  r = await dm.remove({ email: 'charlie@jadin-jones.com', idkey: 'charlie', isAdmin: true, org }, 'T1', { id: 'T1__ann-a-com__bob-a-com', msgId: theirs.id }, ctx);
  ok('admin deletes any message (Studio report)', r.statusCode === 200 && !conv().messages.some(m => m.id === theirs.id));

  const big = []; for (let i = 0; i < 400; i++) big.push({ id: 'm' + i, body: 'y'.repeat(3000) });
  const fitted = dm.fit(big);
  ok('a long conversation keeps the newest messages under the size cap', fitted.length <= 300 && JSON.stringify(fitted).length <= 850000 && fitted[fitted.length - 1].id === 'm399');

  r = await dm.list(ann, 'T1', ctx);
  ok('inbox: the caller\'s conversations in this group', r.statusCode === 200 && r.body.convs.length === 1 && r.body.convs[0].id === 'T1__ann-a-com__bob-a-com');
  ok('inbox: never another person\'s email', JSON.stringify(r.body).indexOf('bob@a.com') < 0 && !('participants' in r.body.convs[0]) && !('mailedAt' in r.body.convs[0]));
  r = await dm.list(Object.assign({}, ann, { org: {} }), 'T1', ctx);
  ok('inbox: group switched off returns nothing', r.statusCode === 200 && r.body.dm === false && r.body.convs.length === 0);
  r = await dm.list({ email: 'dual@a.com', idkey: 'dual-a-com', org }, 'T1', ctx);
  ok('inbox: someone in no conversation gets none', r.body.convs.length === 0);
  r = await dm.setPref(ann, 'T1', { off: true }, ctx);
  ok('switch: member turns own off', r.statusCode === 200 && docs['dmprefs/ann@a.com'].off === true);
  r = await dm.list(ann, 'T1', ctx);
  ok('inbox reports the caller\'s own switch', r.body.off === true);
  r = await dm.setPref(ann, 'T1', { off: 'no' }, ctx);
  ok('switch: not true/false refused', r.statusCode === 400);
  await dm.setPref(ann, 'T1', { off: false }, ctx);
  r = await dm.report(ann, 'T1', {}, ctx);
  ok('report: members refused', r.statusCode === 403);
  r = await dm.report({ email: 'charlie@jadin-jones.com', isAdmin: true, org }, 'T1', {}, ctx);
  ok('report: admin sees every conversation in the group', r.statusCode === 200 && r.body.convs.length === 2);

  // ---- "Name is typing" ----
  const TY = 'dmtyping/T1__ann-a-com__bob-a-com';
  r = await dm.typing(ann, 'T1', { to: 'bob-a-com', on: true }, ctx);
  ok('typing: accepted', r.statusCode === 200 && r.body.ok === true);
  ok('typing: stored for the pair, with a first name', docs[TY] && docs[TY].t['ann-a-com'] > 0 && docs[TY].names['ann-a-com'] === 'Ann' && docs[TY].idkeys.join() === 'ann-a-com,bob-a-com');
  r = await dm.list(bob, 'T1', ctx);
  ok('typing: the other person gets it in the inbox', r.body.typing && r.body.typing['ann-a-com'] && r.body.typing['ann-a-com'].n === 'Ann' && r.body.typing['ann-a-com'].t > 0);
  r = await dm.list(ann, 'T1', ctx);
  ok('typing: never echoed back to the typer', Object.keys(r.body.typing).length === 0);
  await dm.typing(ann, 'T1', { to: 'bob-a-com', on: false }, ctx);
  r = await dm.list(bob, 'T1', ctx);
  ok('typing: stopping clears it', Object.keys(r.body.typing).length === 0);
  await dm.typing(ann, 'T1', { to: 'bob-a-com', on: true }, ctx);
  await send(ann, { to: 'bob-a-com', body: 'hello again' });
  r = await dm.list(bob, 'T1', ctx);
  ok('typing: sending ends it', Object.keys(r.body.typing).length === 0);
  delete docs[TY];
  docs['jj_playbook/resp:T1:bob-a-com'] = Object.assign(V({ name: 'Bob Ray', email: 'bob@a.com', blocked: [{ id: 'ann-a-com' }] }), { ownerEmail: 'bob@a.com' });
  r = await dm.typing(ann, 'T1', { to: 'bob-a-com', on: true }, ctx);
  ok('typing: someone who blocked you is told nothing and sees nothing', r.statusCode === 200 && !docs[TY]);
  docs['jj_playbook/resp:T1:bob-a-com'] = Object.assign(V({ name: 'Bob Ray', email: 'bob@a.com' }), { ownerEmail: 'bob@a.com' });
  docs['dmprefs/bob@a.com'] = { off: true };
  r = await dm.typing(ann, 'T1', { to: 'bob-a-com', on: true }, ctx);
  ok('typing: not sent to someone with direct messages off', r.statusCode === 200 && !docs[TY]);
  delete docs['dmprefs/bob@a.com'];
  r = await dm.typing(Object.assign({}, ann, { org: {} }), 'T1', { to: 'bob-a-com', on: true }, ctx);
  ok('typing: group switched off writes nothing', r.statusCode === 200 && !docs[TY]);
  r = await dm.typing(ann, 'T1', { to: 'ann-a-com', on: true }, ctx);
  ok('typing: to yourself refused', r.statusCode === 400);
  r = await dm.typing(ann, 'T1', { to: 'Bad Id!', on: true }, ctx);
  ok('typing: bad id refused', r.statusCode === 400);
  r = await dm.typing({ email: 'x@a.com', idkey: 'x-a-com', org, own: null }, 'T1', { to: 'bob-a-com', on: true }, ctx);
  ok('typing: a stranger writes nothing', r.statusCode === 200 && !docs[TY]);

  // ---- read receipts ----
  const CV = 'dms/T1__ann-a-com__bob-a-com';
  r = await dm.seen(bob, 'T1', { to: 'ann-a-com' }, ctx);
  ok('seen: accepted', r.statusCode === 200 && r.body.ok === true);
  ok('seen: the reader\'s stamp is stored', docs[CV] && docs[CV].seenAt['bob-a-com'] > 0);
  r = await dm.list(ann, 'T1', ctx);
  ok('seen: the sender sees it in the inbox', r.body.convs[0].seen['bob-a-com'] > 0);
  const stamp = docs[CV].seenAt['bob-a-com'];
  await send(ann, { to: 'bob-a-com', body: 'one more' });
  ok('seen: a new message keeps the other person\'s stamp', docs[CV].seenAt['bob-a-com'] === stamp);
  ok('seen: sending counts as the sender having read', docs[CV].seenAt['ann-a-com'] > 0);
  docs['jj_playbook/resp:T1:ann-a-com'] = Object.assign(V({ name: 'Ann Lee', email: 'ann@a.com', blocked: [{ id: 'bob-a-com' }] }), { ownerEmail: 'ann@a.com' });
  const before = docs[CV].seenAt['bob-a-com'];
  docs[CV].seenAt['bob-a-com'] = 1;
  await dm.seen(bob, 'T1', { to: 'ann-a-com' }, ctx);
  ok('seen: no receipt across a block', docs[CV].seenAt['bob-a-com'] === 1);
  docs['jj_playbook/resp:T1:ann-a-com'] = Object.assign(V({ name: 'Ann Lee', email: 'ann@a.com' }), { ownerEmail: 'ann@a.com' });
  r = await dm.seen({ email: 'gone@a.com', idkey: 'zed-a-com', org, own: { name: 'Zed' } }, 'T1', { to: 'ann-a-com' }, ctx);
  ok('seen: no conversation, nothing written', r.statusCode === 200 && !docs['dms/T1__ann-a-com__zed-a-com']);
  r = await dm.seen(bob, 'T1', { to: 'bob-a-com' }, ctx);
  ok('seen: to yourself refused', r.statusCode === 400);
  r = await dm.seen(Object.assign({}, bob, { org: {} }), 'T1', { to: 'ann-a-com' }, ctx);
  ok('seen: group switched off writes nothing', r.statusCode === 200);

  /* ---- editing your own message ---- */
  seed();
  await send(ann, { to: 'bob-a-com', body: 'Original words' });
  await send(bob, { to: 'ann-a-com', body: 'Bob wrote this' });
  const am = conv().messages.find(m => m.from === 'ann-a-com'), bm = conv().messages.find(m => m.from === 'bob-a-com');
  const CID = 'T1__ann-a-com__bob-a-com';
  r = await dm.edit(ann, 'T1', { id: CID, msgId: am.id, text: '  Better words ' }, ctx);
  ok('edit: writer changes their own message', r.statusCode === 200 && r.body.message.body === 'Better words' && r.body.message.editedAt > 0, JSON.stringify(r.body));
  ok('edit: stored, marked edited, other fields kept', conv().messages.find(m => m.id === am.id).body === 'Better words' && conv().messages.find(m => m.id === am.id).editedAt > 0 && conv().messages.find(m => m.id === am.id).createdAt === am.createdAt && conv().messages.find(m => m.id === am.id).from === 'ann-a-com');
  ok('edit: the other message is untouched', conv().messages.find(m => m.id === bm.id).body === 'Bob wrote this' && !conv().messages.find(m => m.id === bm.id).editedAt);
  r = await dm.edit(ann, 'T1', { id: CID, msgId: bm.id, text: 'Hacked' }, ctx);
  ok('edit: not someone else\'s message', r.statusCode === 403 && r.body.code === 'not-yours' && conv().messages.find(m => m.id === bm.id).body === 'Bob wrote this');
  r = await dm.edit({ email: 'charlie@jadin-jones.com', idkey: 'charlie', isAdmin: true, org }, 'T1', { id: CID, msgId: bm.id, text: 'Admin words' }, ctx);
  ok('edit: not even an admin', r.statusCode === 403 && conv().messages.find(m => m.id === bm.id).body === 'Bob wrote this');
  r = await dm.edit(ann, 'T1', { id: CID, msgId: am.id, text: '   ' }, ctx);
  ok('edit: cannot empty a text message', r.statusCode === 400 && r.body.code === 'empty');
  r = await dm.edit(ann, 'T1', { id: CID, msgId: am.id, text: 'x'.repeat(dm.BODY_MAX + 1) }, ctx);
  ok('edit: too long refused', r.statusCode === 400 && r.body.code === 'too-long');
  r = await dm.edit(ann, 'T1', { id: CID, msgId: 'abcdef12', text: 'x' }, ctx);
  ok('edit: missing message', r.statusCode === 404);
  r = await dm.edit(ann, 'T1', { id: 'T2__ann-a-com__bob-a-com', msgId: am.id, text: 'x' }, ctx);
  ok('edit: conversation from another group refused', r.statusCode === 400);
  r = await dm.edit({ email: 'eve@a.com', idkey: 'eve-a-com', isAdmin: false, org }, 'T1', { id: CID, msgId: am.id, text: 'Eve' }, ctx);
  ok('edit: a stranger to the conversation refused', r.statusCode === 403);
  r = await dm.edit(ann, 'T1', { id: CID, msgId: am.id, text: 'Better words' }, ctx);
  ok('edit: same words is a no-op', r.statusCode === 200);
  await send(ann, { to: 'bob-a-com', body: 'Latest one' });
  const lm = conv().messages[conv().messages.length - 1];
  await dm.edit(ann, 'T1', { id: CID, msgId: lm.id, text: 'Latest, fixed' }, ctx);
  ok('edit: the conversation list shows the new last words', conv().lastBody === 'Latest, fixed');
  ok('edit: the stored message carries the edit mark the app shows', conv().messages.some(m => m.id === lm.id && m.editedAt > 0));

  docs['dmprefs/bob@a.com'] = { off: true };
  const off = await dm.offMap(['ann@a.com', 'BOB@a.com']);
  ok('Members list: who has direct messages off', off['bob@a.com'] === true && !off['ann@a.com']);

  console.log(bad ? bad + ' of ' + n + ' FAILED' : 'dm: all ' + n + ' checks passed');
  process.exit(bad ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
