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

/* ---- the sending hour: from 2:30pm Central, winter (UTC-6) and summer (UTC-5) ---- */
assert.strictEqual(T.period(at('2026-12-15T20:29:00Z')), null);                  // 2:29pm
const p = T.period(at('2026-12-15T20:35:00Z'));                                  // 2:35pm
assert.deepStrictEqual([p.date, new Date(p.to).toISOString(), new Date(p.from).toISOString()],
  ['2026-12-15', '2026-12-15T20:30:00.000Z', '2026-12-14T20:30:00.000Z']);
assert.ok(T.period(at('2026-12-15T21:29:00Z')));                                 // 3:29pm, still in the hour
assert.strictEqual(T.period(at('2026-12-15T21:30:00Z')), null);                  // 3:30pm
assert.strictEqual(T.period(at('2026-12-15T13:05:00Z')), null);                  // 7:05am
assert.strictEqual(new Date(T.period(at('2026-07-01T19:40:00Z')).to).toISOString(), '2026-07-01T19:30:00.000Z');
// the day the clocks go forward (8 Mar 2026): the period still starts at 2:30pm the day before
const dst = T.period(at('2026-03-08T19:40:00Z'));
assert.strictEqual(new Date(dst.from).toISOString(), '2026-03-07T20:30:00.000Z');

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
const NOW = at('2026-12-15T20:35:00Z');
put('org:COMMUNITY26', { code: 'COMMUNITY26', name: 'Championship Playbook Community' });
put('org:QUIET26', { code: 'QUIET26', name: 'Quiet Co', chatEnabled: true });
put('org:NOCHAT26', { code: 'NOCHAT26', name: 'No Chat Co' });
store['chat:COMMUNITY26'] = { messages: [
  { id: 'old', authorIdkey: 'a', authorName: 'Ann Lee', body: 'SECRET-OLD', createdAt: at('2026-12-14T19:00:00Z') },   // before the period
  { id: 'm1', authorIdkey: 'a', authorName: 'Ann Lee', body: 'SECRET-ONE', createdAt: at('2026-12-15T15:00:00Z') },
  { id: 'm2', authorIdkey: 'a', authorName: 'Ann Lee', body: 'SECRET-TWO', createdAt: at('2026-12-15T16:00:00Z'), mentions: ['b'] }
] };
store['chat:QUIET26'] = { messages: [{ id: 'q', authorIdkey: 'z', authorName: 'Zed', body: 'x', createdAt: at('2026-12-10T16:00:00Z') }] };
store['chat:NOCHAT26'] = { messages: [{ id: 'n', authorIdkey: 'z', authorName: 'Zed', body: 'x', createdAt: at('2026-12-15T16:00:00Z') }] };
put('resp:COMMUNITY26:a', { name: 'Ann Lee', email: 'ann@x.com' });        // wrote them all: no email
put('resp:COMMUNITY26:b', { name: 'Bob Ray', email: 'Bob@X.com' });        // gets it, with a mention
put('resp:COMMUNITY26:c', { name: 'Cy', email: 'cy@bad.com' });            // the mail server refuses
put('resp:COMMUNITY26:d', { name: 'Di', email: 'di@x.com' }); put('rev:COMMUNITY26:d', {});   // access removed
put('resp:COMMUNITY26:e', { name: 'Ed' });                                 // no address
put('resp:QUIET26:q1', { name: 'Q', email: 'q@x.com' });
put('resp:NOCHAT26:n1', { name: 'N', email: 'n@x.com' });

(async () => {
  const RealNow = Date.now;
  Date.now = () => NOW;
  let r = JSON.parse((await fn.handler()).body);
  assert.deepStrictEqual([r.groups, r.sent, r.failed, r.quiet], [1, 1, 1, 1]);
  assert.deepStrictEqual(sent.map(m => m.to), ['bob@x.com']);
  assert.strictEqual(sent[0].subject, '2 new messages in the Championship Playbook Community chat');
  assert.ok(sent[0].html.includes('Ann Lee posted in the last day.') && sent[0].html.includes('Ann Lee mentioned you.'));
  assert.ok(sent[0].html.includes('?go=chat%3ACOMMUNITY26'));
  assert.ok(!/SECRET/.test(sent[0].html + sent[0].text), 'no message text in the email');
  const mark = JSON.parse(store['chatdig:COMMUNITY26'].value);
  assert.deepStrictEqual([mark.date, Object.keys(mark.done), Object.keys(mark.failed)], ['2026-12-15', ['b'], ['c']]);

  // ten minutes on: nobody is mailed twice; the refused address is tried again
  Date.now = () => NOW + 600000;
  r = JSON.parse((await fn.handler()).body);
  assert.deepStrictEqual([r.sent, r.already, r.failed], [0, 1, 1]);
  assert.strictEqual(sent.length, 1);

  // outside the hour: nothing at all
  Date.now = () => at('2026-12-15T23:00:00Z');
  r = JSON.parse((await fn.handler()).body);
  assert.ok(r.idle && sent.length === 1);

  // next day, nothing new: no email; a message at 7:00pm yesterday would have counted
  Date.now = () => at('2026-12-16T20:35:00Z');
  r = JSON.parse((await fn.handler()).body);
  assert.deepStrictEqual([r.groups, r.sent], [0, 0]);
  store['chat:COMMUNITY26'].messages.push({ id: 'eve', authorIdkey: 'b', authorName: 'Bob Ray', body: 'late', createdAt: at('2026-12-16T01:00:00Z') });
  r = JSON.parse((await fn.handler()).body);
  assert.deepStrictEqual([r.groups, r.sent], [1, 1]);
  assert.strictEqual(sent[1].to, 'ann@x.com');
  Date.now = RealNow;

  require('fs').writeFileSync('/tmp/chat-digest-preview.html', sent[0].html);
  console.log('chat-digest: all checks passed');
})().catch(e => { console.error(e); process.exit(1); });
