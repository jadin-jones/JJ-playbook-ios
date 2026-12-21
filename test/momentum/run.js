/* Checks for the Momentum message functions. Run: node test/momentum/run.js
   Firestore, sign-in, the mailer and push are stubbed; nothing leaves this machine. */
const assert = require('assert');
const Module = require('module');
const path = require('path');

const store = {}, members = {};
const put = (id, v) => { store[id] = { value: JSON.stringify(v) }; };
const val = id => JSON.parse(store[id].value);
const doc = id => ({ id, exists: id in store, data: () => store[id], get: k => (store[id] || {})[k] });
const col = {
  doc: id => ({ get: async () => doc(id), set: async v => { store[id] = v; }, delete: async () => { delete store[id]; } }),
  where(f, op, v) { const q = Object.create(col); q._lo = op === '>=' ? v : this._lo; q._hi = op === '<' ? v : this._hi; return q; },
  async get() { return { docs: Object.keys(store).filter(k => k >= this._lo && k < this._hi).sort().map(doc) }; }
};
const memCol = { doc: e => ({ get: async () => ({ exists: e in members, get: k => (members[e] || {})[k] }) }) };
const mails = [], pushes = [];
const fakes = {
  firebase: { admin: { firestore: { FieldPath: { documentId() {} } },
      messaging: () => ({ sendEachForMulticast: async m => { pushes.push(m); return { responses: m.tokens.map(() => ({ success: true })) }; } }) },
    app: () => ({}), db: () => ({ collection: n => (n === 'members' ? memCol : col) }), missingEnv: () => [],
    auth: () => ({ verifyIdToken: async t => { const [email, prov] = t.split('|'); return { email, email_verified: true, uid: 'u', firebase: { sign_in_provider: prov || 'password' } }; } }),
    tokenFailure: () => ({ status: 401, error: 'Sign in again', code: 'expired' }) },
  ms: { isMicrosoft: t => t.firebase.sign_in_provider === 'microsoft.com', isConfirmed: async () => true },
  mailer: { missingMailEnv: () => [], sendMail: async m => { if (/bad\.com/.test(m.to)) throw new Error('550 no such user'); mails.push(m); return true; } }
};
const load = Module._load;
Module._load = function (req) {
  if (/firebase-admin$/.test(req)) return fakes.firebase;
  if (/ms-verify$/.test(req)) return fakes.ms;
  if (/mailer$/.test(req)) return fakes.mailer;
  return load.apply(this, arguments);
};
process.env.FIREBASE_PROJECT_ID = 'test-6b2ab';
const api = require(path.join(__dirname, '../../netlify/functions/momentum.js'));
const sender = require(path.join(__dirname, '../../netlify/functions/momentum-send.js'));
const lib = require(path.join(__dirname, '../../netlify/lib/momentum.js'));

const C = 'COMM26';
put('org:' + C, { code: C, name: 'Championship Teams Community', momentumEnabled: true });
put('org:OTHER1', { code: 'OTHER1', name: 'Other' });
const add = (email, name, code) => { const k = email.toLowerCase().replace(/[^a-z0-9]+/g, '-');
  put('resp:' + (code || C) + ':' + k, { name, email }); members[email] = { orgs: ((members[email] || {}).orgs || []).concat(code || C) }; return k; };
const bill = add('bill@foth.com', 'Bill'), jen = add('jen@grande.com', 'Jen'); add('x@bad.com', 'Bad');
add('gone@foth.com', 'Gone'); put('rev:' + C + ':gone-foth-com', { email: 'gone@foth.com' });
add('oth@x.com', 'Oth', 'OTHER1');
put('push:' + bill, { token: 'tok-bill', idkey: bill, code: C });
put('push:charlie-jadin-jones-com', { token: 'tok-charlie', idkey: 'charlie-jadin-jones-com' });
put('push:TT36:zz', { token: 'tok-tt', idkey: bill });

const real = Date.now; let clock = Date.parse('2026-12-20T18:00:00Z'); Date.now = () => clock;
const call = async (who, method, body, q) => {
  const ev = { httpMethod: method, headers: who ? { authorization: 'Bearer ' + who } : {},
    queryStringParameters: Object.assign({ code: C }, q || {}), body: body ? JSON.stringify(Object.assign({ code: C }, body)) : null };
  const r = await api.handler(ev); let b = {}; try { b = JSON.parse(r.body); } catch (e) { b = r.body; }
  return { s: r.statusCode, b, raw: r };
};
const ADMIN = 'charlie@jadin-jones.com';
const PNG = 'data:image/jpeg;base64,/9j/4AAQSkZJRg==';

(async () => {
  /* who may do what */
  assert.strictEqual((await call('', 'GET')).s, 401);
  assert.strictEqual((await call('stranger@x.com', 'GET')).s, 403);
  assert.strictEqual((await call('oth@x.com', 'GET', null, { code: 'OTHER1' })).b.code, 'off');
  assert.strictEqual((await call('bill@foth.com', 'POST', { action: 'save', title: 'x', body: 'y', at: clock })).s, 403);
  assert.strictEqual((await call(ADMIN + '|microsoft.com', 'POST', { action: 'save', title: 'x', body: 'y', at: clock })).s, 403);

  /* writing one */
  assert.strictEqual((await call(ADMIN, 'POST', { action: 'save', title: '', body: 'y', at: clock })).s, 400);
  assert.strictEqual((await call(ADMIN, 'POST', { action: 'save', title: 'T', at: clock })).s, 400);            // nothing in it
  assert.strictEqual((await call(ADMIN, 'POST', { action: 'save', title: 'T', video: 'javascript:alert(1)', at: clock })).s, 400);
  assert.strictEqual((await call(ADMIN, 'POST', { action: 'save', title: 'T', body: 'y' })).s, 400);            // no time
  const AT = Date.parse('2026-12-21T13:00:00Z');                                   // Monday 7:00am Central
  let r = await call(ADMIN, 'POST', { action: 'save', title: ' Eat the  Grey ', video: 'https://vimeo.com/123456', thumb: PNG, at: AT });
  assert.strictEqual(r.s, 200);
  const v = r.b.messages[0];
  assert.deepStrictEqual([v.title, v.video, v.status, v.sentTo, v.at], ['Eat the Grey', 'https://vimeo.com/123456', 'scheduled', 0, AT]);
  r = await call(ADMIN, 'POST', { action: 'save', title: 'Joe the Builder', sub: 'Story Review', body: 'Joe is a builder.\r\n\r\n\r\n\r\nHe measured twice.', at: AT + 7 * 86400000 });
  const w = r.b.messages[0];
  assert.strictEqual(w.body, 'Joe is a builder.\n\nHe measured twice.');
  assert.strictEqual(r.b.messages.length, 2);

  /* members see nothing until its time */
  assert.strictEqual((await call('bill@foth.com', 'GET')).b.messages.length, 0);
  /* editing keeps the picture unless a new one is given; '' removes it */
  r = await call(ADMIN, 'POST', { action: 'save', id: v.id, title: 'Eat the Grey', video: 'https://vimeo.com/123456', at: AT });
  assert.strictEqual(r.b.messages.find(m => m.id === v.id).thumb, PNG);
  /* the thumbnail for the email, with no sign-in */
  r = await call('', 'GET', null, { thumb: v.id });
  assert.deepStrictEqual([r.s, r.raw.headers['Content-Type'], r.raw.isBase64Encoded, r.raw.body], [200, 'image/jpeg', true, '/9j/4AAQSkZJRg==']);
  assert.strictEqual((await call('', 'GET', null, { thumb: w.id })).s, 404);
  assert.strictEqual((await call('', 'GET', null, { thumb: '../org' })).s, 404);

  /* a test goes to the admin alone, marked, with their own phone told */
  r = await call(ADMIN, 'POST', { action: 'test', id: v.id });
  assert.deepStrictEqual([r.s, r.b.test.to, r.b.test.pushed, mails.length, mails[0].to, mails[0].subject], [200, ADMIN, 1, 1, ADMIN, '[Test] Eat the Grey']);
  assert.ok(/Watch this week&#?3?9?;?s message|Watch this week's message/.test(mails[0].html) && mails[0].html.indexOf('/api/momentum?thumb=' + v.id) > 0);
  assert.ok(mails[0].html.indexOf(encodeURIComponent('mom:' + C + ':' + v.id)) > 0 && mails[0].replyTo === 'charlie@jadin-jones.com');
  assert.deepStrictEqual([pushes[0].tokens, pushes[0].notification.title, pushes[0].notification.body], [['tok-charlie'], 'New Weekly Message from Jadin | Jones', '▶ Video: Eat the Grey']);
  assert.strictEqual(val('mom:' + C + ':' + v.id).sentAt, undefined);              // a test sends nothing for real
  mails.length = 0; pushes.length = 0;

  /* the scheduled sender: nothing early, once at its time, never twice */
  let s = await sender._test.run(clock);
  assert.deepStrictEqual([s.messages, mails.length], [0, 0]);
  clock = AT + 5 * 60000;
  s = await sender._test.run(clock);
  assert.deepStrictEqual([s.messages, s.sent, s.failed, s.pushed], [1, 2, 1, 1]);
  assert.deepStrictEqual(mails.map(m => m.to).sort(), ['bill@foth.com', 'jen@grande.com']);     // not the revoked one, not OTHER1
  assert.deepStrictEqual(pushes[0].tokens, ['tok-bill']);                           // never a Twin Thieves token
  let sv = val('mom:' + C + ':' + v.id);
  assert.ok(sv.sentAt && Object.keys(sv.done).length === 2 && Object.keys(sv.failed).length === 1);
  clock += 10 * 60000; s = await sender._test.run(clock);
  assert.deepStrictEqual([s.messages, mails.length], [0, 2]);
  /* now members see it, and only it */
  r = await call('bill@foth.com', 'GET');
  assert.deepStrictEqual([r.b.messages.length, r.b.messages[0].title, r.b.messages[0].status], [1, 'Eat the Grey', undefined]);
  r = await call(ADMIN, 'GET');
  const a = r.b.messages.find(m => m.id === v.id);
  assert.deepStrictEqual([a.status, a.sentTo, a.pushed, a.failed.length], ['sent', 2, 1, 1]);
  assert.ok(/x@bad\.com/.test(a.failed[0]));

  /* who opened it: members record an open, admins' own opens do not count */
  assert.deepStrictEqual([a.audience, a.seen.length, a.notSeen], [3, 0, ['Bad', 'Bill', 'Jen']]);
  assert.strictEqual((await call('', 'POST', { action: 'seen', id: v.id })).s, 401);
  assert.strictEqual((await call('stranger@x.com', 'POST', { action: 'seen', id: v.id })).s, 403);
  assert.strictEqual((await call('oth@x.com', 'POST', { action: 'seen', id: v.id })).s, 403);            // member of another program
  assert.strictEqual((await call('bill@foth.com', 'POST', { action: 'seen', id: w.id })).s, 404);        // not out yet
  assert.strictEqual((await call('bill@foth.com', 'POST', { action: 'seen', id: 'nope12345' })).s, 404);
  r = await call(ADMIN, 'POST', { action: 'seen', id: v.id }); assert.strictEqual(r.b.counted, false);
  assert.strictEqual(r.s, 200);
  r = await call('bill@foth.com', 'POST', { action: 'seen', id: v.id }); assert.deepStrictEqual([r.s, r.b.counted], [200, true]);
  clock += 3600000;
  r = await call('bill@foth.com', 'POST', { action: 'seen', id: v.id }); assert.strictEqual(r.s, 200);
  const rec = val('momseen:' + C + ':' + v.id + ':' + bill);
  assert.deepStrictEqual([rec.count, rec.name, rec.email, rec.at - rec.first], [2, 'Bill', 'bill@foth.com', 3600000]);
  assert.strictEqual((await call('bill@foth.com', 'GET')).b.messages[0].seen, undefined);                // members never see who else opened it
  r = await call(ADMIN, 'GET');
  const a2 = r.b.messages.find(m => m.id === v.id);
  assert.deepStrictEqual([a2.seen.length, a2.seen[0].name, a2.seen[0].count, a2.notSeen], [1, 'Bill', 2, ['Bad', 'Jen']]);
  assert.strictEqual(r.b.messages.find(m => m.id === w.id).seen.length, 0);

  /* the written one: email shows the opening lines and Read */
  mails.length = 0; clock = AT + 7 * 86400000 + 60000;
  s = await sender._test.run(clock);
  assert.strictEqual(s.sent, 2);
  assert.ok(mails[0].html.indexOf('Joe is a builder.') > 0 && mails[0].html.indexOf('Read this week') > 0 && mails[0].html.indexOf('thumb=') < 0);
  assert.strictEqual(pushes[pushes.length - 1].notification.body, 'Joe the Builder');

  /* one that was due long ago is not mailed late; an admin can send it */
  mails.length = 0;
  r = await call(ADMIN, 'POST', { action: 'save', title: 'Late', body: 'b', at: clock + 3600000 });
  const late = r.b.messages.find(m => m.title === 'Late');
  clock += 9 * 3600000;
  s = await sender._test.run(clock);
  assert.deepStrictEqual([s.messages, s.missed, mails.length], [0, 1, 0]);
  r = await call(ADMIN, 'GET'); assert.strictEqual(r.b.messages.find(m => m.id === late.id).missed, true);
  r = await call(ADMIN, 'POST', { action: 'send-now', id: late.id });
  assert.deepStrictEqual([r.s, r.b.sent.emails, r.b.sent.failed, mails.length], [200, 2, 1, 2]);
  assert.strictEqual((await call(ADMIN, 'POST', { action: 'send-now', id: late.id })).s, 409);   // not twice

  /* a new message dated in the past is filed without an email */
  mails.length = 0;
  r = await call(ADMIN, 'POST', { action: 'save', title: 'Old one', body: 'archive', at: clock - 30 * 86400000 });
  s = await sender._test.run(clock);
  assert.strictEqual(mails.length, 0);
  assert.ok((await call('bill@foth.com', 'GET')).b.messages.some(m => m.title === 'Old one'));

  /* delete */
  const old = r.b.messages.find(m => m.title === 'Old one');
  r = await call(ADMIN, 'POST', { action: 'delete', id: old.id });
  assert.ok(!r.b.messages.some(m => m.id === old.id));

  /* off for the program: the sender skips it */
  put('org:' + C, { code: C, name: 'Championship Teams Community', momentumEnabled: false });
  await call(ADMIN, 'POST', { action: 'save', title: 'Off', body: 'b', at: clock + 1000 });
  clock += 60000; mails.length = 0;
  s = await sender._test.run(clock); assert.strictEqual(mails.length, 0);
  assert.strictEqual((await call('bill@foth.com', 'GET')).b.code, 'off');

  assert.ok(/tap Resources\./.test(lib.render({ orgName: 'X', m: { title: 'T', body: 'b' }, link: 'https://x' }).html));
  assert.ok(/tap Inbox\./.test(lib.render({ orgName: "Champion's Circle", m: { title: 'T', body: 'b' }, link: 'https://x', tab: 'Inbox' }).text));
  assert.strictEqual(lib.teaser('one two three four five six', 15), 'one two three...');
  Date.now = real;
  console.log('momentum: all checks passed');
})().catch(e => { console.error(e); process.exit(1); });
