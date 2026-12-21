/* Checks for netlify/functions/chat-digest.js. Run: node test/chat-digest/run.js
   Firestore and the mailer are stubbed; nothing leaves this machine. */
const assert = require('assert');
const Module = require('module');
const path = require('path');

const store = {};                        // id -> Firestore document data
const put = (id, v) => { store[id] = { value: JSON.stringify(v) }; };
const doc = id => ({ id, exists: id in store, data: () => store[id], get: k => (store[id] || {})[k] });
const col = {
  doc: id => ({ get: async () => doc(id), set: async v => { store[id] = v; }, delete: async () => { delete store[id]; } }),
  where(f, op, v) { const q = Object.create(col); q._lo = op === '>=' ? v : this._lo; q._hi = op === '<' ? v : this._hi; return q; },
  async get() { return { docs: Object.keys(store).filter(k => k >= this._lo && k < this._hi).sort().map(doc) }; }
};
const sent = [];
const fakes = {
  firebase: { admin: { firestore: { FieldPath: { documentId() {} } } }, db: () => ({ collection: () => col }), missingEnv: () => [] },
  mailer: { missingMailEnv: () => [], sendMail: async m => { if (/bad\.com/.test(m.to)) throw new Error('550 no such user'); sent.push(m); } }
};
const load = Module._load;
Module._load = function (req) {
  if (/firebase-admin$/.test(req)) return fakes.firebase;
  if (/lib\/mailer$/.test(req)) return fakes.mailer;
  return load.apply(this, arguments);
};
process.env.FIREBASE_PROJECT_ID = 'test-6b2ab';
const fn = require(path.join(__dirname, '../../netlify/functions/chat-digest.js'));
const T = fn._test;
const at = iso => Date.parse(iso);

assert.strictEqual(T.MAIL_GAP, 30 * 60000);

/* ---- which groups ---- */
assert.ok(T.chatOn({ chatEnabled: true }));
assert.ok(T.chatOn({ name: "Champion's Circle" }) && !T.chatOn({ name: "Champion's Circle", orgType: 'org' }));
assert.ok(T.chatOn({ name: 'Championship Playbook Community' }));
assert.ok(!T.chatOn({ name: 'Acme' }) && !T.chatOn(null));

/* ---- what one member is told ---- */
const M = [
  { id: '1', authorIdkey: 'a', authorName: 'Ann Lee', body: 'hi' },
  { id: '2', authorIdkey: 'b', authorName: 'Bob Ray', body: 'yo', mentions: ['c'] },
  { id: '3', authorIdkey: 'a', authorName: 'Ann Lee', body: 'again' }
];
assert.deepStrictEqual(T.forMember(M, 'c'), { count: 3, names: ['Ann Lee', 'Bob Ray'], mentioned: ['Bob Ray'] });
assert.deepStrictEqual(T.forMember(M, 'a'), { count: 1, names: ['Bob Ray'], mentioned: [] });
assert.strictEqual(T.forMember([M[0], M[2]], 'a'), null);                        // only their own messages
assert.strictEqual(T.nameList(['A', 'B', 'C', 'D']), 'A, B and 2 others');
assert.strictEqual(T.nameList(['A', 'B', 'C']), 'A, B and 1 other');

/* ---- the email ---- */
const mail = T.render({ orgName: 'A & B <Co>', count: 1, names: ['Ann <b>'], mentioned: [], link: 'https://x/?go=chat%3AX' });
assert.strictEqual(mail.subject, '1 new message in the A & B <Co> chat');
assert.ok(mail.html.includes('A &amp; B &lt;Co&gt;') && mail.html.includes('Ann &lt;b&gt;') && !mail.html.includes('<b>'));
assert.ok(mail.html.includes('Viewing on your phone?') && mail.text.includes('Viewing on your phone?'));
assert.ok(mail.html.includes('Open the chat') && mail.text.includes('https://x/?go=chat%3AX'));

/* ---- a whole run ---- */
const MIN = 60000;
const T0 = at('2026-12-15T20:35:00Z');
put('org:COMMUNITY26', { code: 'COMMUNITY26', name: 'Championship Playbook Community' });
put('org:QUIET26', { code: 'QUIET26', name: 'Quiet Co', chatEnabled: true });
put('org:NOCHAT26', { code: 'NOCHAT26', name: 'No Chat Co' });
const msg = (id, who, name, mins, extra) => Object.assign({ id, authorIdkey: who, authorName: name, body: 'SECRET-' + id, createdAt: T0 + mins * MIN }, extra || {});
store['chat:COMMUNITY26'] = { messages: [
  msg('old', 'a', 'Ann Lee', -120),                         // before mailing began
  msg('m1', 'a', 'Ann Lee', -5),
  msg('m2', 'a', 'Ann Lee', -2, { mentions: ['b'] })
] };
store['chat:QUIET26'] = { messages: [msg('q', 'z', 'Zed', -300)] };
store['chat:NOCHAT26'] = { messages: [msg('n', 'z', 'Zed', -3)] };
put('resp:COMMUNITY26:a', { name: 'Ann Lee', email: 'ann@x.com' });        // wrote them all: no email
put('resp:COMMUNITY26:b', { name: 'Bob Ray', email: 'Bob@X.com' });        // gets it, with a mention
put('resp:COMMUNITY26:c', { name: 'Cy', email: 'cy@bad.com' });            // the mail server refuses
put('resp:COMMUNITY26:d', { name: 'Di', email: 'di@x.com' }); put('rev:COMMUNITY26:d', {});   // access removed
put('resp:COMMUNITY26:e', { name: 'Ed' });                                 // no address
put('resp:COMMUNITY26:f', { name: 'Flo', email: 'flo@x.com' });            // already read them in the app
store['chat:COMMUNITY26:seen'] = { seen: { f: { n: 'Flo', up: T0 - 2 * MIN, t: T0 } } };
put('resp:QUIET26:q1', { name: 'Q', email: 'q@x.com' });
put('resp:NOCHAT26:n1', { name: 'N', email: 'n@x.com' });

const run = async t => { Date.now = () => t; return JSON.parse((await fn.handler()).body); };
const to = () => sent.map(m => m.to);

(async () => {
  const RealNow = Date.now;
  let r = await run(T0);
  // soon after a message: Bob (mention) and nobody else; Cy's address is refused; Flo had read it
  assert.deepStrictEqual([r.groups, r.sent, r.failed, r.read, r.quiet], [1, 1, 1, 1, 1]);
  assert.deepStrictEqual(to(), ['bob@x.com']);
  assert.strictEqual(sent[0].subject, '2 new messages in the Championship Playbook Community chat');
  assert.ok(sent[0].html.includes('Ann Lee posted in the chat.') && sent[0].html.includes('Ann Lee mentioned you.'));
  assert.ok(sent[0].html.includes('?go=chat%3ACOMMUNITY26'));
  assert.ok(!/SECRET/.test(sent[0].html + sent[0].text), 'no message text in the email');
  assert.ok(sent[0].html.includes('every 30 minutes'));
  let mark = JSON.parse(store['chatmail:COMMUNITY26'].value);
  assert.deepStrictEqual([Object.keys(mark.failed), mark.upTo.b, mark.upTo.f, mark.upTo.c], [['c'], T0 - 2 * MIN, T0 - 2 * MIN, undefined]);
  assert.ok(!/SECRET/.test(JSON.stringify(mark)));

  // five minutes on, nothing new: nobody is mailed twice (the refused address waits out its 30 minutes)
  r = await run(T0 + 5 * MIN);
  assert.deepStrictEqual([r.sent, r.failed], [0, 0]);

  // a new message 10 minutes in: Bob was mailed 10 minutes ago, so he waits; Cy is still backing off
  store['chat:COMMUNITY26'].messages.push(msg('m3', 'a', 'Ann Lee', 10));
  // Flo had read up to m2 only, so the new one is news for her and she was never mailed: she gets it now
  r = await run(T0 + 11 * MIN);
  assert.deepStrictEqual([r.sent, r.failed], [1, 0]);
  assert.ok(r.waiting >= 1);
  assert.deepStrictEqual(to(), ['bob@x.com', 'flo@x.com']);
  assert.strictEqual(sent[1].subject, '1 new message in the Championship Playbook Community chat');

  // another message arrives (Bob's); Bob is still inside his 30 minutes and waits, Ann (never mailed) hears about it
  store['chat:COMMUNITY26'].messages.push(msg('m4', 'b', 'Bob Ray', 20));
  r = await run(T0 + 25 * MIN);
  assert.deepStrictEqual(to(), ['bob@x.com', 'flo@x.com', 'ann@x.com']);
  assert.ok(sent[2].html.includes('Bob Ray posted in the chat.'));

  // 30 minutes after his first email Bob gets one, with what he has not been told about
  // (m3 from Ann; m4 is his own). Cy's refused address is tried again too and refused again.
  r = await run(T0 + 31 * MIN);
  assert.deepStrictEqual([r.sent, r.failed], [1, 1]);
  assert.strictEqual(sent[3].to, 'bob@x.com');
  assert.strictEqual(sent[3].subject, '1 new message in the Championship Playbook Community chat');
  assert.ok(sent[3].html.includes('Ann Lee posted in the chat.'));

  // much later: Flo (mailed at 11 min, and never told about Bob's message) hears about it, nobody else does
  r = await run(T0 + 90 * MIN);
  assert.deepStrictEqual(to().slice(4), ['flo@x.com']);
  // quiet again: nothing more, and old history is never replayed
  const n = sent.length;
  r = await run(T0 + 130 * MIN);
  assert.strictEqual(sent.length, n);
  assert.ok(!sent.some(m => /SECRET-old/.test(m.html + m.text)));

  // a brand new group: mailing starts at its first run, not at the beginning of time
  put('org:NEW26', { code: 'NEW26', name: 'New Co', chatEnabled: true });
  store['chat:NEW26'] = { messages: [msg('x1', 'z', 'Zed', -600), msg('x2', 'z', 'Zed', 129)] };
  put('resp:NEW26:n1', { name: 'Nia', email: 'nia@x.com' });
  r = await run(T0 + 131 * MIN);
  const nia = sent.filter(m => m.to === 'nia@x.com');
  assert.strictEqual(nia.length, 1);
  assert.strictEqual(nia[0].subject, '1 new message in the New Co chat');
  Date.now = RealNow;

  require('fs').writeFileSync('/tmp/chat-digest-preview.html', sent[0].html);
  console.log('chat-digest: all checks passed');
})().catch(e => { console.error(e); process.exit(1); });
