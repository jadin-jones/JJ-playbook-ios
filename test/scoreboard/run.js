/* Checks for netlify/functions/scoreboard.js. Run: node test/scoreboard/run.js
   Firestore and sign-in are stubbed; nothing leaves this machine. */
const assert = require('assert');
const Module = require('module');
const path = require('path');

const store = {}, members = {};
const put = (id, v) => { store[id] = { value: JSON.stringify(v) }; };
const val = id => JSON.parse(store[id].value);
const doc = id => ({ id, exists: id in store, data: () => store[id], get: k => (store[id] || {})[k] });
const col = {
  doc: id => ({ _id: id, get: async () => doc(id), set: async v => { store[id] = v; } }),
  where(f, op, v) { const q = Object.create(col); q._lo = op === '>=' ? v : this._lo; q._hi = op === '<' ? v : this._hi; return q; },
  async get() { return { docs: Object.keys(store).filter(k => k >= this._lo && k < this._hi).sort().map(doc) }; }
};
const memCol = { doc: e => ({ get: async () => ({ exists: e in members, get: k => (members[e] || {})[k] }) }) };
const dbi = { collection: n => (n === 'members' ? memCol : col),
  runTransaction: async fn => fn({ get: async r => doc(r._id), set: (r, v) => { store[r._id] = v; } }) };
const fakes = {
  firebase: { admin: { firestore: { FieldPath: { documentId() {} } } }, db: () => dbi, missingEnv: () => [],
    auth: () => ({ verifyIdToken: async t => { if (t === 'bad') throw new Error('x'); const [email, prov] = t.split('|'); return { email, email_verified: true, uid: 'u', firebase: { sign_in_provider: prov || 'password' } }; } }),
    tokenFailure: () => ({ status: 401, error: 'Sign in again', code: 'expired' }) },
  ms: { isMicrosoft: t => t.firebase.sign_in_provider === 'microsoft.com', isConfirmed: async () => true }
};
const load = Module._load;
Module._load = function (req) {
  if (/firebase-admin$/.test(req)) return fakes.firebase;
  if (/lib\/ms-verify$/.test(req)) return fakes.ms;
  return load.apply(this, arguments);
};
process.env.FIREBASE_PROJECT_ID = 'jj-playbook-dev';
const fn = require(path.join(__dirname, '../../netlify/functions/scoreboard.js'));
const T = fn._test;

/* ---- helpers ---- */
const NAMES = ['Foth', 'Grande Cheese Company', 'Evans Transportation', 'Badger Mining Corporation', 'C3 Organization', 'Tanduo'];
assert.strictEqual(T.teamFromEmail('bill@foth.com', NAMES), 'Foth');
assert.strictEqual(T.teamFromEmail('a@grande.com', NAMES), 'Grande Cheese Company');
assert.strictEqual(T.teamFromEmail('k@evanstrans.com', NAMES), 'Evans Transportation');
assert.strictEqual(T.teamFromEmail('b@badgerminingcorp.com', NAMES), 'Badger Mining Corporation');
assert.strictEqual(T.teamFromEmail('b@c3ingenuity.com', NAMES), 'C3 Organization');
assert.strictEqual(T.teamFromEmail('x@tanduo.io', NAMES), 'Tanduo');
assert.strictEqual(T.teamFromEmail('charlie@jadin-jones.com', NAMES), '');
assert.strictEqual(T.teamFromEmail('x@gmail.com', NAMES), '');
assert.strictEqual(T.monthOf(Date.parse('2027-01-01T05:30:00Z')), '2026-12');   // 11:30pm Central, Dec 31
assert.strictEqual(T.monthOf(Date.parse('2027-01-01T06:30:00Z')), '2027-01');
assert.strictEqual(T.quarterOf(Date.parse('2027-03-31T12:00:00Z')), '2027-Q1');
assert.strictEqual(T.quarterOf(Date.parse('2027-04-01T12:00:00Z')), '2027-Q2');
assert.deepStrictEqual(T.monthsBack(Date.parse('2027-02-10T12:00:00Z'), 4), ['2026-11', '2026-12', '2027-01', '2027-02']);
assert.strictEqual(T.numOf('$1,200'), 1200); assert.strictEqual(T.numOf(''), null); assert.strictEqual(T.numOf('abc'), null);

/* ---- a program ---- */
const C = 'COMM26';
put('org:' + C, { name: 'Community', scoreboardEnabled: true, checkinOn: true, checkinAuto: true, orgsList: NAMES.map(name => ({ name })) });
put('org:OFF1', { name: 'Other', orgsList: [{ name: 'Foth' }] });
const add = (email, name, code) => { const k = email.toLowerCase().replace(/[^a-z0-9]+/g, '-');
  put('resp:' + (code || C) + ':' + k, { name, email }); members[email] = { orgs: (members[email] ? members[email].orgs : []).concat(code || C) }; return k; };
const bill = add('bill@foth.com', 'Bill H'), gina = add('gina@foth.com', 'Gina W'), jen = add('jen@grande.com', 'Jenny D');
const solo = add('pat@gmail.com', 'Pat G');
add('gone@foth.com', 'Gone'); put('rev:' + C + ':gone-foth-com', { email: 'gone@foth.com' });
add('bill@foth.com', 'Bill H', 'OFF1');
put('resp:' + C + ':sample-x', { name: 'Sample', email: 's@foth.com' });

const real = Date.now; let clock = Date.parse('2027-01-19T16:00:00Z'); Date.now = () => clock;
const call = async (who, method, body, code) => {
  const ev = { httpMethod: method, headers: who ? { authorization: 'Bearer ' + who } : {},
    queryStringParameters: { code: code || C }, body: body ? JSON.stringify(Object.assign({ code: code || C }, body)) : null };
  const r = await fn.handler(ev); return { s: r.statusCode, b: JSON.parse(r.body || '{}') };
};

(async () => {
  /* who may read it */
  assert.strictEqual((await call('', 'GET')).s, 401);
  assert.strictEqual((await call('stranger@x.com', 'GET')).s, 403);
  assert.strictEqual((await call('gone@foth.com', 'GET')).s, 403);                 // access ended
  assert.strictEqual((await call('bill@foth.com', 'GET', null, 'OFF1')).b.code, 'off');   // not switched on
  assert.strictEqual((await call('bill@foth.com', 'GET', null, 'NOPE')).s, 404);

  /* the empty board */
  let r = await call('bill@foth.com', 'GET');
  assert.strictEqual(r.s, 200);
  assert.deepStrictEqual(r.b.teams.map(t => t.name), NAMES);
  assert.deepStrictEqual(r.b.teams[0].leaders.map(l => l.name), ['Bill H', 'Gina W']);   // no revoked, no sample
  assert.deepStrictEqual([r.b.me.team, r.b.me.needsTeam, r.b.me.isAdmin, r.b.totals.wins, r.b.top], ['Foth', false, false, 0, '']);
  assert.strictEqual(r.b.unassigned, undefined);                                   // admins only

  /* logging wins */
  assert.strictEqual((await call('bill@foth.com', 'POST', { action: 'win', text: '   ' })).s, 400);
  r = await call('bill@foth.com', 'POST', { action: 'win', text: '  Closeout docs\n filed  early ' });
  assert.strictEqual(r.s, 200);
  assert.deepStrictEqual([r.b.feed[0].text, r.b.feed[0].team, r.b.feed[0].name, r.b.feed[0].mine, r.b.feed[0].canEdit],
    ['Closeout docs filed early', 'Foth', 'Bill H', true, true]);
  assert.strictEqual(r.b.feed[0].idkey, undefined);
  const winId = r.b.feed[0].id;
  clock += 60000; await call('jen@grande.com', 'POST', { action: 'win', text: 'Audit done' });
  clock += 60000; r = await call('gina@foth.com', 'POST', { action: 'win', text: 'x'.repeat(400) });
  assert.strictEqual(r.b.feed[0].text.length, 140);
  assert.deepStrictEqual([r.b.totals.wins, r.b.top, r.b.teams[0].wins, r.b.teams[1].wins], [3, 'Foth', 2, 1]);
  assert.deepStrictEqual(r.b.feed.map(w => w.mine), [true, false, false]);

  /* someone the app cannot place picks their organization once */
  r = await call('pat@gmail.com', 'GET'); assert.strictEqual(r.b.me.needsTeam, true);
  assert.strictEqual((await call('pat@gmail.com', 'POST', { action: 'win', text: 'A win' })).b.code, 'need-team');
  assert.strictEqual((await call('pat@gmail.com', 'POST', { action: 'win', text: 'A win', team: 'Not A Team' })).b.code, 'need-team');
  r = await call('pat@gmail.com', 'POST', { action: 'win', text: 'A win', team: 'Tanduo' });
  assert.deepStrictEqual([r.s, r.b.me.team, r.b.me.needsTeam], [200, 'Tanduo', false]);
  assert.strictEqual((await call('pat@gmail.com', 'POST', { action: 'win', text: 'Another' })).s, 200);   // not asked again

  /* editing and deleting: own, first 24 hours */
  assert.strictEqual((await call('gina@foth.com', 'POST', { action: 'win-edit', id: winId, text: 'Mine now' })).s, 403);
  assert.strictEqual((await call('gina@foth.com', 'POST', { action: 'win-delete', id: winId })).s, 403);
  r = await call('bill@foth.com', 'POST', { action: 'win-edit', id: winId, text: 'Closeout docs filed two weeks early' });
  assert.ok(r.b.feed.some(w => w.id === winId && w.text === 'Closeout docs filed two weeks early'));
  clock += 25 * 3600000;
  assert.strictEqual((await call('bill@foth.com', 'POST', { action: 'win-edit', id: winId, text: 'Late' })).s, 403);
  assert.strictEqual((await call('bill@foth.com', 'POST', { action: 'win-delete', id: winId })).s, 403);
  r = await call('bill@foth.com', 'GET'); assert.strictEqual(r.b.feed.find(w => w.id === winId).canEdit, false);
  r = await call('bill@foth.com', 'POST', { action: 'win', text: 'Oops' });
  const oops = r.b.feed[0].id;
  r = await call('bill@foth.com', 'POST', { action: 'win-delete', id: oops });
  assert.ok(!r.b.feed.some(w => w.id === oops));

  /* one commitment a month, then locked */
  assert.strictEqual((await call('bill@foth.com', 'POST', { action: 'commit', text: '' })).s, 400);
  r = await call('bill@foth.com', 'POST', { action: 'commit', text: 'Send closeout docs to agencies' });
  assert.deepStrictEqual([r.s, r.b.me.commit, r.b.teams[0].leaders[0].commit], [200, 'Send closeout docs to agencies', 'Send closeout docs to agencies']);
  r = await call('bill@foth.com', 'POST', { action: 'commit', text: 'Something easier' });
  assert.deepStrictEqual([r.s, r.b.code], [409, 'set']);
  assert.strictEqual((await call('bill@foth.com', 'GET')).b.me.commit, 'Send closeout docs to agencies');
  clock = Date.parse('2027-02-16T16:00:00Z');                                      // next month: a new one
  r = await call('bill@foth.com', 'GET'); assert.strictEqual(r.b.me.commit, '');
  r = await call('bill@foth.com', 'POST', { action: 'commit', text: 'February thing' });
  assert.strictEqual(r.b.me.commit, 'February thing');
  assert.strictEqual(val('sb:' + C).commits['2027-01'][bill].text, 'Send closeout docs to agencies');

  /* rating last month's commitment: once, only their own, only if there was one */
  r = await call('bill@foth.com', 'GET');
  assert.deepStrictEqual([r.b.me.toRate && r.b.me.toRate.month, r.b.me.toRate && r.b.me.toRate.text, r.b.totals.onTrack], ['2027-01', 'Send closeout docs to agencies', null]);
  assert.strictEqual((await call('gina@foth.com', 'GET')).b.me.toRate, null);
  assert.strictEqual((await call('gina@foth.com', 'POST', { action: 'rate', rating: 'green' })).s, 404);       // nothing to rate
  assert.strictEqual((await call('bill@foth.com', 'POST', { action: 'rate', rating: 'purple' })).s, 400);
  r = await call('bill@foth.com', 'POST', { action: 'rate', rating: 'yellow', note: ' two of three  sent ' });
  assert.deepStrictEqual([r.s, r.b.me.toRate, r.b.totals.onTrack, r.b.totals.rated], [200, null, 0, 1]);
  const dots = r.b.teams[0].leaders[0].months;
  assert.deepStrictEqual(dots.map(d => d.m + ':' + d.rating + ':' + d.set), ['2026-10::false', '2026-11::false', '2026-12::false', '2027-01:yellow:true', '2027-02::true']);
  assert.deepStrictEqual([dots[3].text, r.b.teams[0].leaders[0].ft, r.b.teams[0].leaders[0].streak], ['Send closeout docs to agencies', 0, 0]);
  assert.strictEqual(val('sb:' + C).commits['2027-01'][bill].ratingNote, 'two of three sent');
  assert.deepStrictEqual([(await call('bill@foth.com', 'POST', { action: 'rate', rating: 'green' })).s], [409]);   // once
  assert.strictEqual((await call('bill@foth.com', 'POST', { action: 'rate-fix', idkey: bill, rating: 'green' })).s, 403);
  r = await call('charlie@jadin-jones.com', 'POST', { action: 'rate-fix', idkey: bill, rating: 'green' });
  assert.deepStrictEqual([r.b.totals.onTrack, r.b.teams[0].leaders[0].months[3].rating], [100, 'green']);
  assert.deepStrictEqual([r.b.teams[0].leaders[0].ft, r.b.teams[0].leaders[0].streak, r.b.teams[0].ft4, r.b.totals.ft4], [100, 1, 100, 100]);
  r = await call('charlie@jadin-jones.com', 'POST', { action: 'rate-fix', idkey: bill, rating: '' });
  assert.strictEqual((await call('bill@foth.com', 'GET')).b.me.toRate.month, '2027-01');                          // cleared: can rate again
  await call('bill@foth.com', 'POST', { action: 'rate', rating: 'green' });

  /* admin actions are admin-only; a Microsoft sign-in is never an admin */
  for (const a of ['hide', 'commit-fix', 'settings', 'rate-fix'])
    assert.strictEqual((await call('bill@foth.com', 'POST', { action: a, id: winId })).s, 403);
  assert.strictEqual((await call('charlie@jadin-jones.com|microsoft.com', 'GET')).s, 403);
  r = await call('charlie@jadin-jones.com', 'GET');
  assert.deepStrictEqual([r.s, r.b.me.isAdmin, r.b.me.needsTeam], [200, true, true]);
  assert.ok(Array.isArray(r.b.unassigned));
  const before = r.b.totals.wins;
  r = await call('charlie@jadin-jones.com', 'POST', { action: 'hide', id: winId });
  assert.deepStrictEqual([r.b.totals.wins, r.b.hidden.length, r.b.feed.some(w => w.id === winId)], [before - 1, 1, false]);
  r = await call('charlie@jadin-jones.com', 'POST', { action: 'hide', id: winId, hidden: false });
  assert.strictEqual(r.b.totals.wins, before);
  r = await call('charlie@jadin-jones.com', 'POST', { action: 'commit-fix', idkey: bill, text: 'Fixed wording' });
  assert.strictEqual(r.b.teams[0].leaders[0].commit, 'Fixed wording');
  r = await call('charlie@jadin-jones.com', 'POST', { action: 'settings', fundamental: 'Energy',
    goals: { Foth: 'Roll the Playbook out', Nope: 'x' }, teams: { [solo]: 'Foth', 'no-one': 'Foth' } });
  assert.deepStrictEqual([r.b.fundamental, r.b.teams[0].goal, r.b.teams[0].leaders.map(l => l.name).join()], ['Energy', 'Roll the Playbook out', 'Bill H,Gina W,Pat G']);
  assert.deepStrictEqual(Object.keys(val('sb:' + C).goals), ['Foth']);

  /* a day's limit, and wins from last quarter drop off the count */
  clock = Date.parse('2027-02-17T16:00:00Z');
  for (let i = 0; i < 20; i++) { clock += 1000; assert.strictEqual((await call('jen@grande.com', 'POST', { action: 'win', text: 'w' + i })).s, 200); }
  assert.strictEqual((await call('jen@grande.com', 'POST', { action: 'win', text: 'one more' })).s, 429);
  r = await call('jen@grande.com', 'GET'); assert.strictEqual(r.b.top, 'Grande Cheese Company');
  clock = Date.parse('2027-04-02T16:00:00Z');
  r = await call('jen@grande.com', 'GET');
  assert.deepStrictEqual([r.b.totals.wins, r.b.feed.length, r.b.top], [0, 0, '']);
  assert.strictEqual(val('sb:' + C).wins.length > 20, true);                       // nothing is deleted

  /* ---- the monthly check-in: opens at the call; a commitment is set once ---- */
  const setOrg = patch => put('org:' + C, Object.assign(val('org:' + C), patch));
  clock = Date.parse('2027-05-04T16:00:00Z');                                      // May: the once-only rules (nothing scheduled)
  r = await call('bill@foth.com', 'GET'); assert.strictEqual(r.b.checkin.state, 'none');
  assert.strictEqual((await call('bill@foth.com', 'POST', { action: 'commit', text: 'May thing' })).s, 200);
  assert.strictEqual((await call('gina@foth.com', 'POST', { action: 'commit', text: 'Gina May' })).s, 200);
  const open = Date.parse('2027-06-08T16:00:00Z');                                 // call: Tue Jun 8, 11:00am Central
  setOrg({ checkinAt: open });
  r = await call('bill@foth.com', 'GET'); assert.strictEqual(r.b.checkin.state, 'none');   // set for a later month: May is untouched
  clock = Date.parse('2027-06-02T16:00:00Z');                                      // June, before the call
  r = await call('bill@foth.com', 'GET');
  assert.deepStrictEqual([r.b.checkin.state, r.b.checkin.at, r.b.me.last.text, r.b.me.last.rating], ['before', open, 'May thing', '']);
  r = await call('bill@foth.com', 'POST', { action: 'commit', text: 'Too early' });
  assert.deepStrictEqual([r.s, r.b.code], [403, 'not-open']);
  assert.strictEqual((await call('bill@foth.com', 'POST', { action: 'rate', rating: 'green' })).b.code, 'not-open');
  assert.strictEqual((await call('bill@foth.com', 'POST', { action: 'win', text: 'wins are never held back' })).s, 200);
  clock = open + 60000;                                                            // the call has started
  r = await call('bill@foth.com', 'GET'); assert.strictEqual(r.b.checkin.state, 'open');
  r = await call('bill@foth.com', 'POST', { action: 'rate', rating: 'yellow' });
  assert.deepStrictEqual([r.s, r.b.me.last.rating], [200, 'yellow']);
  r = await call('bill@foth.com', 'POST', { action: 'rate', rating: 'green' });   // changed their mind, same day
  assert.deepStrictEqual([r.s, r.b.me.last.rating], [200, 'green']);
  r = await call('bill@foth.com', 'POST', { action: 'commit', text: 'June first try' });
  assert.strictEqual(r.b.me.commit, 'June first try');
  clock = Date.parse('2027-06-09T04:30:00Z');                                      // 11:30pm Central, still the call day
  r = await call('bill@foth.com', 'POST', { action: 'commit', text: 'June final' }); // once it is in, it is in: no change, even on the call day
  assert.deepStrictEqual([r.s, r.b.code], [409, 'set']);
  r = await call('bill@foth.com', 'GET');
  assert.deepStrictEqual([r.b.me.commit, r.b.checkin.state], ['June first try', 'open']);
  assert.strictEqual(val('sb:' + C).commits['2027-06'][bill].editedAt, undefined);
  /* follow-through: Foth has Bill green; Gina unrated and a third with no commitment count against it */
  const foth = r.b.teams.find(t => t.name === 'Foth');
  assert.deepStrictEqual([foth.ft, foth.green, foth.leaders.length, r.b.topFt], [33, 1, 3, 'Foth']);
  assert.strictEqual(r.b.teams.find(t => t.name === 'Tanduo').ft, null);           // nobody on the team
  clock = Date.parse('2027-06-09T16:00:00Z');                                      // the day after
  r = await call('bill@foth.com', 'GET'); assert.strictEqual(r.b.checkin.state, 'after');
  assert.strictEqual((await call('bill@foth.com', 'POST', { action: 'commit', text: 'Rewritten later' })).b.code, 'set');
  assert.strictEqual((await call('bill@foth.com', 'POST', { action: 'rate', rating: 'red' })).b.code, 'rated');
  r = await call('gina@foth.com', 'POST', { action: 'rate', rating: 'green' });   // missed the call: still once
  assert.deepStrictEqual([r.s, r.b.teams.find(t => t.name === 'Foth').ft], [200, 67]);
  assert.strictEqual((await call('gina@foth.com', 'POST', { action: 'commit', text: 'Gina June' })).s, 200);
  assert.strictEqual((await call('gina@foth.com', 'POST', { action: 'commit', text: 'Gina again' })).b.code, 'set');
  r = await call('charlie@jadin-jones.com', 'POST', { action: 'commit-fix', idkey: bill, text: 'Fixed by an admin' });
  assert.strictEqual(r.b.teams.find(t => t.name === 'Foth').leaders.find(l => l.idkey === bill).commit, 'Fixed by an admin');
  clock = Date.parse('2027-07-06T16:00:00Z');                                      // July: June's time is stale, once-only again
  r = await call('bill@foth.com', 'GET'); assert.deepStrictEqual([r.b.checkin.state, r.b.checkin.at], ['none', 0]);
  assert.strictEqual((await call('bill@foth.com', 'POST', { action: 'commit', text: 'July thing' })).s, 200);
  assert.strictEqual(T.checkin({ checkinAt: 'x' }, clock).state, 'none');
  /* with no time set, the check-in opens when the month's session starts */
  clock = Date.parse('2027-08-03T16:00:00Z');
  put('events:' + C, [{ id: 'e1', startsAt: Date.parse('2027-08-17T16:00:00Z') }, { id: 'e2', startsAt: Date.parse('2027-08-24T16:00:00Z') }, { id: 'e0', startsAt: Date.parse('2027-07-13T16:00:00Z') }]);
  delete T.sessionCache[C];
  r = await call('bill@foth.com', 'GET');
  assert.deepStrictEqual([r.b.checkin.state, r.b.checkin.at], ['before', Date.parse('2027-08-17T16:00:00Z')]);
  assert.strictEqual((await call('bill@foth.com', 'POST', { action: 'commit', text: 'Early' })).b.code, 'not-open');
  clock = Date.parse('2027-08-17T16:05:00Z');
  r = await call('bill@foth.com', 'POST', { action: 'commit', text: 'August thing' });
  assert.deepStrictEqual([r.s, r.b.checkin.state, r.b.me.commit], [200, 'open', 'August thing']);
  setOrg({ checkinAt: Date.parse('2027-08-20T15:00:00Z') });                       // a time set in the Studio wins
  r = await call('bill@foth.com', 'GET'); assert.deepStrictEqual([r.b.checkin.state, r.b.checkin.at], ['before', Date.parse('2027-08-20T15:00:00Z')]);
  clock = Date.parse('2027-09-07T16:00:00Z'); delete T.sessionCache[C];            // a month with no session and no time: once-only
  r = await call('bill@foth.com', 'GET'); assert.strictEqual(r.b.checkin.state, 'none');

  /* ---- the halfway check ---- */
  put('events:' + C, [{ id: 'e9', startsAt: Date.parse('2027-10-05T16:00:00Z') }]); delete T.sessionCache[C]; setOrg({ checkinAt: 0 });
  clock = Date.parse('2027-10-05T16:10:00Z');                                      // the call: Oct 5
  assert.strictEqual((await call('bill@foth.com', 'POST', { action: 'commit', text: 'October thing' })).s, 200);
  assert.strictEqual((await call('gina@foth.com', 'POST', { action: 'commit', text: 'Gina October' })).s, 200);
  r = await call('bill@foth.com', 'GET'); assert.deepStrictEqual([r.b.me.pulse.due, r.b.me.pulse.value], [false, '']);
  assert.strictEqual((await call('bill@foth.com', 'POST', { action: 'pulse', value: 'on' })).b.code, 'not-yet');
  const pushes = []; const pushEach = async list => { pushes.push(list); return list.length; };
  let n = await fn.nudge(Date.parse('2027-10-18T15:00:00Z'), pushEach, () => 'https://x');   // day 18: a day early
  assert.deepStrictEqual([n.programs, pushes.length], [0, 0]);
  clock = Date.parse('2027-10-19T13:00:00Z');                                      // day 19, 8am Central: due in the app, too early to notify
  r = await call('bill@foth.com', 'GET'); assert.strictEqual(r.b.me.pulse.due, true);
  n = await fn.nudge(clock, pushEach, () => 'https://x'); assert.strictEqual(n.programs, 0);
  assert.strictEqual((await call('bill@foth.com', 'POST', { action: 'pulse', value: 'maybe' })).s, 400);
  r = await call('bill@foth.com', 'POST', { action: 'pulse', value: 'behind' });
  assert.deepStrictEqual([r.s, r.b.me.pulse.due, r.b.me.pulse.value, r.b.teams.find(t => t.name === 'Foth').leaders.find(l => l.idkey === bill).pulse], [200, false, 'behind', 'behind']);
  assert.strictEqual((await call('jen@grande.com', 'POST', { action: 'pulse', value: 'on' })).s, 404);   // no commitment this month
  clock = Date.parse('2027-10-19T15:00:00Z');                                      // 10am Central: the nudge goes to Gina only
  n = await fn.nudge(clock, pushEach, () => 'https://x');
  assert.deepStrictEqual([n.programs, n.people, pushes.length, pushes[0].map(x => x.idkey)], [1, 1, 1, [gina]]);
  assert.ok(/Gina October/.test(pushes[0][0].body) && pushes[0][0].link === 'https://x/?go=sb%3A' + C);
  n = await fn.nudge(clock + 3600000, pushEach, () => 'https://x'); assert.deepStrictEqual([n.programs, pushes.length], [0, 1]);   // once a month
  assert.strictEqual(T.halfDay({ checkinAt: 0 }, Date.parse('2027-11-02T16:00:00Z')), 15);                                    // no session: the 15th
  assert.strictEqual(T.halfDay({ checkinOn: true, checkinAuto: true, _sessionAt: Date.parse('2027-11-20T17:00:00Z') }, Date.parse('2027-11-21T17:00:00Z')), 25);   // never later than the 25th

  /* ---- small groups: each member follows their own group's session ---- */
  const G = 'CIRC26';
  put('org:' + G, { name: 'Circle', scoreboardEnabled: true, checkinOn: true, checkinAuto: true, orgsList: [{ name: 'Foth' }] });
  const mk = (email, name, smallGroup) => { const k = email.toLowerCase().replace(/[^a-z0-9]+/g, '-'); put('resp:' + G + ':' + k, { name, email, smallGroup }); members[email] = { orgs: (members[email] ? members[email].orgs : []).concat(G) }; return k; };
  const one = mk('one@foth.com', 'One', 'g1'), two = mk('two@foth.com', 'Two', 'g2'); mk('both@foth.com', 'Both', 'both'); mk('none@foth.com', 'None', '');
  const g2At = Date.parse('2027-12-09T16:00:00Z'), g1At = Date.parse('2027-12-16T17:00:00Z');
  put('events:' + G, [{ id: 'a', startsAt: g2At, group: 'g2' }, { id: 'b', startsAt: g1At, group: 'g1' }]);
  clock = Date.parse('2027-12-10T16:00:00Z');                                      // the day after group 2 met; group 1 has not
  const st = async who => { const x = (await call(who, 'GET', null, G)).b.checkin; return [x.state, x.at]; };
  assert.deepStrictEqual(await st('two@foth.com'), ['after', g2At]);
  assert.deepStrictEqual(await st('one@foth.com'), ['before', g1At]);
  assert.deepStrictEqual(await st('both@foth.com'), ['after', g2At]);              // in both: the earlier one
  assert.deepStrictEqual(await st('none@foth.com'), ['none', 0]);                  // in neither: no session of theirs this month
  assert.strictEqual((await call('one@foth.com', 'POST', { action: 'commit', text: 'Early' }, G)).b.code, 'not-open');
  assert.strictEqual((await call('two@foth.com', 'POST', { action: 'commit', text: 'Two December' }, G)).s, 200);
  clock = g1At + 60000;
  assert.strictEqual((await call('one@foth.com', 'POST', { action: 'commit', text: 'One December' }, G)).s, 200);
  /* the nudge follows each group too: group 2 on the 23rd, group 1 on the 25th (the cap) */
  pushes.length = 0;
  n = await fn.nudge(Date.parse('2027-12-23T16:00:00Z'), pushEach, () => 'https://x');
  assert.deepStrictEqual(pushes.map(l => l.map(x => x.idkey)), [[two]]);
  n = await fn.nudge(Date.parse('2027-12-25T16:00:00Z'), pushEach, () => 'https://x');
  assert.deepStrictEqual(pushes.map(l => l.map(x => x.idkey)), [[two], [one]]);
  n = await fn.nudge(Date.parse('2027-12-26T16:00:00Z'), pushEach, () => 'https://x');
  assert.strictEqual(pushes.length, 2);                                            // nobody twice

  /* ---- from the Zoom chat: admins only, and it only fills gaps ---- */
  clock = Date.parse('2028-01-20T17:30:00Z');                                      // January: December is last month
  assert.strictEqual((await call('one@foth.com', 'POST', { action: 'import', entries: [{ idkey: two, rating: 'green' }] }, G)).s, 403);
  assert.strictEqual((await call('two@foth.com', 'POST', { action: 'rate', rating: 'red' }, G)).s, 200);   // Two rated in the app
  r = await call('charlie@jadin-jones.com', 'POST', { action: 'import', entries: [
    { idkey: one, rating: 'green', commit: '  One January   from chat ' },         // both land
    { idkey: two, rating: 'green', commit: 'Two January from chat' },              // rating kept as entered, commitment lands
    { idkey: 'both-foth-com', rating: 'yellow' },                                  // no December commitment to rate
    { idkey: 'nobody', rating: 'green' }, { idkey: one, rating: 'purple' }] }, G);
  assert.deepStrictEqual([r.s, r.b.imported], [200, { ratings: 1, commits: 2, kept: 1, noLast: 1, unknown: 1 }]);
  const jan = val('sb:' + G).commits['2028-01'], dec = val('sb:' + G).commits['2027-12'];
  assert.deepStrictEqual([jan[one].text, jan[one].source, jan[one].team, dec[one].rating, dec[two].rating], ['One January from chat', 'zoom', 'Foth', 'green', 'red']);
  r = await call('charlie@jadin-jones.com', 'POST', { action: 'import', entries: [{ idkey: one, rating: 'red', commit: 'Changed' }] }, G);
  assert.deepStrictEqual([r.b.imported.kept, val('sb:' + G).commits['2028-01'][one].text], [2, 'One January from chat']);   // pasted twice: nothing changes

  /* ---- with the check-in switched off, a program runs as it did before ---- */
  put('org:OLD26', { name: 'Old', scoreboardEnabled: true, orgsList: [{ name: 'Foth' }] });
  put('resp:OLD26:bill-foth-com', { name: 'Bill H', email: 'bill@foth.com' }); members['bill@foth.com'].orgs.push('OLD26');
  put('events:OLD26', [{ id: 'z', startsAt: Date.parse('2028-02-22T17:00:00Z') }]);
  clock = Date.parse('2028-02-03T17:00:00Z');                                      // before that month's session
  r = await call('bill@foth.com', 'POST', { action: 'commit', text: 'Any time' }, 'OLD26');
  assert.deepStrictEqual([r.s, r.b.checkin.state, r.b.checkin.at, r.b.me.pulse.due], [200, 'none', 0, false]);
  assert.strictEqual((await call('bill@foth.com', 'POST', { action: 'commit', text: 'Again' }, 'OLD26')).b.code, 'set');
  clock = Date.parse('2028-02-20T17:00:00Z');
  assert.strictEqual((await call('bill@foth.com', 'GET', null, 'OLD26')).b.me.pulse.due, false);
  pushes.length = 0; n = await fn.nudge(clock, pushEach, () => 'https://x');
  assert.ok(!pushes.some(l => l.some(x => x.idkey === 'bill-foth-com' && /Any time/.test(x.body))));

  /* ---- the test clock: Dev only ---- */
  const at2 = Date.parse('2029-03-06T17:00:00Z');
  const asOf = async () => JSON.parse((await fn.handler({ httpMethod: 'GET', headers: { authorization: 'Bearer bill@foth.com' }, queryStringParameters: { code: C, asOf: String(at2) } })).body).month;
  assert.strictEqual(await asOf(), '2029-03');                                     // this test runs as the Dev project
  process.env.FIREBASE_PROJECT_ID = 'test-6b2ab';
  assert.strictEqual(await asOf(), T.monthOf(clock));                              // the live site ignores it
  process.env.FIREBASE_PROJECT_ID = 'jj-playbook-dev';

  /* Faces: the profile picture of each person in the wins feed, asked for on
     its own; nobody else's, and not on the ordinary board. */
  {
    const facesOf = async who => JSON.parse((await fn.handler({ httpMethod: 'GET', headers: { authorization: 'Bearer ' + who }, queryStringParameters: { code: C, faces: '1' } })).body);
    await call('gina@foth.com', 'POST', { action: 'win', text: 'A win with a face' });
    const feed = (await call('bill@foth.com', 'GET')).b.feed;
    assert.ok(feed.length > 0);
    const author = feed[0].who, PIC = 'data:image/jpeg;base64,AAAA';
    const quiet = [bill, gina, jen, solo].find(k => !feed.some(w => w.who === k));
    const setPic = (k, v) => { const d = JSON.parse(store['resp:' + C + ':' + k].value); d.avatar = v; put('resp:' + C + ':' + k, d); };
    setPic(author, PIC); if (quiet) setPic(quiet, PIC);
    Object.keys(T.rosterCache).forEach(k => delete T.rosterCache[k]);
    const f = await facesOf('bill@foth.com');
    assert.strictEqual(f.ok, true); assert.strictEqual(f.faces[author], PIC);
    if (quiet) assert.strictEqual(f.faces[quiet], undefined);
    assert.strictEqual(JSON.stringify((await call('bill@foth.com', 'GET')).b).indexOf(PIC), -1);
    setPic(author, 'javascript:alert(1)'); Object.keys(T.rosterCache).forEach(k => delete T.rosterCache[k]);
    assert.strictEqual((await facesOf('bill@foth.com')).faces[author], undefined);
  }
  /* An admin can put a commitment on last month, so there is something to
     rate; a leader cannot, and this month's is left alone. */
  {
    const before = (await call('gina@foth.com', 'GET')).b;
    assert.strictEqual((await call('gina@foth.com', 'POST', { action: 'commit-fix', idkey: gina, text: 'Sneaky', month: 'last' })).s, 403);
    const r2 = await call('charlie@jadin-jones.com', 'POST', { action: 'commit-fix', idkey: gina, text: 'Last month thing', month: 'last' });
    assert.strictEqual(r2.s, 200);
    const g = (await call('gina@foth.com', 'GET')).b;
    assert.deepStrictEqual([g.me.last.text, g.me.last.rating, g.me.toRate.text, g.me.commit], ['Last month thing', '', 'Last month thing', before.me.commit]);
  }
  /* Sent by hand: a program with the check-in on and automatic opening off.
     Nothing opens by itself; an admin sends each step; a leader cannot. */
  {
    const H = 'HAND26';
    put('org:' + H, { name: 'Hand', scoreboardEnabled: true, checkinOn: true, orgsList: [{ name: 'Foth' }] });
    put('resp:' + H + ':' + bill, { name: 'Bill', email: 'bill@foth.com' });
    put('resp:' + H + ':' + gina, { name: 'Gina', email: 'gina@foth.com' });
    members['bill@foth.com'].orgs.push(H); members['gina@foth.com'].orgs.push(H);
    Object.keys(T.rosterCache).forEach(k => delete T.rosterCache[k]);
    const hc = async (who, m, body) => { const ev = { httpMethod: m, headers: { authorization: 'Bearer ' + who } };
      if (m === 'GET') ev.queryStringParameters = { code: H }; else ev.body = JSON.stringify(Object.assign({ code: H }, body));
      const o = await fn.handler(ev); return { s: o.statusCode, b: JSON.parse(o.body) }; };
    clock = Date.parse('2027-09-08T16:00:00Z');
    let h = await hc('bill@foth.com', 'GET');
    assert.deepStrictEqual([h.s, h.b.mode, h.b.checkin.state, h.b.ask.rate, h.b.ask.commit], [200, 'send', 'none', 0, 0]);
    assert.strictEqual((await hc('bill@foth.com', 'POST', { action: 'ask', what: 'rate' })).s, 403);
    assert.strictEqual((await hc('charlie@jadin-jones.com', 'POST', { action: 'ask', what: 'everything' })).s, 400);
    await hc('charlie@jadin-jones.com', 'POST', { action: 'commit-fix', idkey: bill, text: 'August thing', month: 'last' });
    h = await hc('charlie@jadin-jones.com', 'POST', { action: 'ask', what: 'rate', push: false });
    assert.deepStrictEqual([h.s, h.b.sent.what, h.b.sent.owing, h.b.ask.rate, h.b.ask.commit], [200, 'rate', 1, clock, 0]);
    assert.strictEqual(val('org:' + H).sbPing, clock);                       // every open app is told to look
    assert.strictEqual((await hc('bill@foth.com', 'POST', { action: 'rate', rating: 'yellow' })).s, 200);
    clock += 3600000;
    h = await hc('charlie@jadin-jones.com', 'POST', { action: 'ask', what: 'commit', push: false });
    assert.deepStrictEqual([h.b.sent.owing, h.b.ask.rate > 0, h.b.ask.commit], [2, true, clock]);
    assert.strictEqual((await hc('bill@foth.com', 'POST', { action: 'commit', text: 'September thing' })).s, 200);
    assert.strictEqual((await hc('bill@foth.com', 'POST', { action: 'commit', text: 'Again' })).b.code, 'set');
    /* the halfway check follows the send: the 8th + 14 = the 22nd */
    assert.strictEqual((await hc('bill@foth.com', 'GET')).b.me.pulse.due, false);
    clock = Date.parse('2027-09-22T16:00:00Z');
    assert.strictEqual((await hc('bill@foth.com', 'GET')).b.me.pulse.due, true);
    /* The public call link: made by an admin, good for the day, no sign-in.
       A typed name must be that person's; an entry is taken once. */
    {
      const pub = async (m, q) => { const ev = { httpMethod: m, headers: {} };
        if (m === 'GET') ev.queryStringParameters = q; else ev.body = JSON.stringify(q);
        const o = await fn.handler(ev); return { s: o.statusCode, b: JSON.parse(o.body) }; };
      clock = Date.parse('2027-10-12T16:00:00Z');
      assert.strictEqual((await pub('GET', { code: H, t: 'x'.repeat(24) })).s, 404);            // no link yet
      assert.strictEqual((await hc('bill@foth.com', 'POST', { action: 'call-link' })).s, 403);   // admins only
      let a = await hc('charlie@jadin-jones.com', 'POST', { action: 'call-link' });
      const tok = a.b.call.token; assert.ok(tok.length >= 20);
      assert.strictEqual((await hc('charlie@jadin-jones.com', 'POST', { action: 'call-link' })).b.call.token, tok);   // same one all day
      assert.strictEqual((await hc('bill@foth.com', 'GET')).b.call, undefined);                  // leaders never see the key
      assert.strictEqual((await pub('GET', { code: H, t: tok.slice(0, -1) + (tok.slice(-1) === 'a' ? 'b' : 'a') })).s, 404);
      await hc('charlie@jadin-jones.com', 'POST', { action: 'commit-fix', idkey: gina, text: 'Gina September', month: 'last' });
      let p = await pub('GET', { code: H, t: tok });
      assert.deepStrictEqual([p.s, p.b.org, p.b.person, p.b.asked, p.b.rows], [200, 'Hand', null, false, undefined]);   // nobody is listed
      assert.strictEqual((await pub('GET', { code: H, t: tok, name: 'Gin' })).b.person, null);    // the full name, not a guess
      p = await pub('GET', { code: H, t: tok, name: ' GINA ' });
      const g = p.b.person; assert.deepStrictEqual([g.name, g.last, g.rating], ['Gina', 'Gina September', '']);
      assert.strictEqual(JSON.stringify(p.b).indexOf('foth'), -1);                               // no emails, no email-based ids
      assert.strictEqual((await pub('POST', { code: H, t: tok, who: g.who, name: 'Bill', action: 'rate', rating: 'green' })).b.code, 'name');
      assert.strictEqual((await pub('POST', { code: H, t: tok, who: 'nope', name: 'Gina', action: 'rate', rating: 'green' })).s, 404);
      p = await pub('POST', { code: H, t: tok, who: g.who, name: '  gina ', action: 'rate', rating: 'green' });
      assert.deepStrictEqual([p.s, p.b.person.rating], [200, 'green']);
      assert.strictEqual((await pub('POST', { code: H, t: tok, who: g.who, name: 'Gina', action: 'rate', rating: 'red' })).b.code, 'rated');
      assert.strictEqual((await pub('POST', { code: H, t: tok, who: g.who, name: 'Gina', action: 'commit', text: 'Nope' })).s, 400);   // scoring only
      assert.strictEqual((await hc('gina@foth.com', 'GET')).b.me.last.rating, 'green');          // it is on the real board
      /* winning back the month before last: only a Missed or Partly done one, once */
      assert.strictEqual((await pub('POST', { code: H, t: tok, who: g.who, name: 'Gina', action: 'late' })).s, 404);   // nothing to win back
      { const sbh = val('sb:' + H); sbh.commits['2027-08'] = Object.assign({}, sbh.commits['2027-08'], { [gina]: { text: 'Gina August', rating: 'red' } }); put('sb:' + H, sbh); }
      p = await pub('GET', { code: H, t: tok, name: 'Gina' });
      assert.deepStrictEqual(p.b.person.back, { text: 'Gina August', rating: 'red', late: false });
      p = await pub('POST', { code: H, t: tok, who: g.who, name: 'Gina', action: 'late' });
      assert.deepStrictEqual([p.s, p.b.person.back.late], [200, true]);
      assert.strictEqual((await pub('POST', { code: H, t: tok, who: g.who, name: 'Gina', action: 'late' })).b.code, 'late');
      assert.deepStrictEqual([val('sb:' + H).commits['2027-08'][gina].rating, val('sb:' + H).commits['2027-08'][gina].late], ['red', true]);
      /* the results page has its own key; the scoring key does not open it, and it cannot score */
      const vk = a.b.call.view; assert.ok(vk.length >= 20 && vk !== tok);
      assert.strictEqual((await pub('GET', { code: H, v: tok })).s, 404);
      assert.strictEqual((await pub('GET', { code: H, t: vk })).s, 404);
      p = await pub('GET', { code: H, v: vk });
      assert.deepStrictEqual([p.s, p.b.view, p.b.teams.length, p.b.teams[0].name], [200, true, 1, 'Foth']);
      assert.deepStrictEqual(p.b.teams[0].rows.map(r => [r.name, r.last, r.rating]), [['Bill', 'September thing', ''], ['Gina', 'Gina September', 'green']]);
      assert.strictEqual(JSON.stringify(p.b).indexOf('foth.com'), -1);
      /* the results sheet: every month of the year, a cell a month per leader */
      assert.ok(p.b.months.indexOf('2027-01') === 0 && p.b.months.indexOf('2027-12') === 11, 'year of months');
      assert.deepStrictEqual(p.b.teams[0].rows[1].cells['2027-08'], { t: 'Gina August', r: 'red' });
      assert.deepStrictEqual(p.b.teams[0].rows[1].cells['2027-09'], { t: 'Gina September', r: 'green' });
      assert.strictEqual(p.b.standing, false);
      /* the standing results link: admins only, the same until renewed, and it
         keeps working on later days, when today's link has stopped */
      assert.strictEqual((await hc('bill@foth.com', 'POST', { action: 'board-link' })).s, 403);
      let bl = await hc('charlie@jadin-jones.com', 'POST', { action: 'board-link' });
      const bk = bl.b.board.view; assert.ok(bk.length >= 20 && bk !== vk && bk !== tok);
      assert.strictEqual((await hc('charlie@jadin-jones.com', 'POST', { action: 'board-link' })).b.board.view, bk);   // kept
      assert.strictEqual((await hc('bill@foth.com', 'GET')).b.board, undefined);                                       // members never see it
      assert.strictEqual((await pub('GET', { code: H, t: bk })).s, 404);                                                // it cannot score
      assert.strictEqual((await pub('POST', { code: H, t: bk, who: g.who, name: 'Gina', action: 'rate', rating: 'green' })).s, 404);
      const saveClock = clock; clock += 3 * 86400000;
      assert.strictEqual((await pub('GET', { code: H, v: vk })).s, 404);                                                // today's is over
      p = await pub('GET', { code: H, v: bk });
      assert.deepStrictEqual([p.s, p.b.view, p.b.standing, p.b.teams[0].rows.length], [200, true, true, 2]);
      assert.strictEqual(JSON.stringify(p.b).indexOf('foth.com'), -1);
      bl = await hc('charlie@jadin-jones.com', 'POST', { action: 'board-link', renew: true });
      assert.ok(bl.b.board.view !== bk);
      assert.strictEqual((await pub('GET', { code: H, v: bk })).s, 404);                                                // the old one stops
      assert.strictEqual((await pub('GET', { code: H, v: bl.b.board.view })).s, 200);
      bl = await hc('charlie@jadin-jones.com', 'POST', { action: 'board-link', off: true });
      assert.strictEqual(bl.b.board, null);
      clock = saveClock;
      assert.strictEqual((await pub('POST', { code: H, t: vk, who: g.who, name: 'Gina', action: 'rate', rating: 'red' })).s, 404);
      await hc('charlie@jadin-jones.com', 'POST', { action: 'call-link', off: true });
      assert.strictEqual((await pub('GET', { code: H, t: tok })).s, 404);                         // turned off
      a = await hc('charlie@jadin-jones.com', 'POST', { action: 'call-link' });
      assert.notStrictEqual(a.b.call.token, tok);
      const t2 = a.b.call.token; clock += 86400000;
      assert.strictEqual((await pub('GET', { code: H, t: t2 })).s, 404);                          // the next day
      clock = Date.parse('2027-09-22T16:00:00Z');
    }
    /* a program with the check-in off has nothing to send */
    put('org:' + H, { name: 'Hand', scoreboardEnabled: true, orgsList: [{ name: 'Foth' }] });
    h = await hc('charlie@jadin-jones.com', 'POST', { action: 'ask', what: 'rate', push: false });
    assert.deepStrictEqual([h.s, h.b.code], [400, 'off']);
    assert.strictEqual((await hc('bill@foth.com', 'GET')).b.mode, 'off');
  }
  /* ---- the new design (org.sbDesign2) ---- */
  {
    const N = 'NEW26';
    put('org:' + N, { name: 'New', scoreboardEnabled: true, orgsList: [{ name: 'Foth' }, { name: 'Tanduo' }] });
    const a1 = add('a1@foth.com', 'Ann', N), a2 = add('a2@foth.com', 'Ben', N), a3 = add('a3@foth.com', 'Cal', N);
    const t1 = add('t1@tanduo.com', 'Tia', N);
    const nc = (who, m, body) => call(who, m, body, N);
    /* switched off: four past months and this one, no Team Score, no cheering */
    let b = (await nc('a1@foth.com', 'GET')).b;
    assert.deepStrictEqual([b.v2, b.months.length, b.teams[0].score], [false, 5, undefined]);
    let w = await nc('a1@foth.com', 'POST', { action: 'win', text: 'Ann win' });
    const wid = w.b.feed[0].id;
    assert.deepStrictEqual([w.b.feed[0].cheers, w.b.feed[0].cheered], [0, false]);
    assert.strictEqual((await nc('a2@foth.com', 'POST', { action: 'cheer', id: wid })).b.code, 'off');
    /* switched on */
    const org = val('org:' + N); org.sbDesign2 = true; put('org:' + N, org);
    b = (await nc('a1@foth.com', 'GET')).b;
    assert.deepStrictEqual([b.v2, b.months.length, b.months[11], b.teams[0].score], [true, 12, b.month, null]);   // nothing to score yet
    /* Foth: three leaders, two past months with commitments; Ann kept both,
       Ben kept one, Cal set none. Tanduo: Tia kept both. */
    const months = b.months, sbv = val('sb:' + N);
    const m1 = months[9], m2 = months[10];
    sbv.commits[m1] = { [a1]: { text: 'x', rating: 'green' }, [a2]: { text: 'x', rating: 'red' }, [t1]: { text: 'x', rating: 'green' } };
    sbv.commits[m2] = { [a1]: { text: 'x', rating: 'green' }, [a2]: { text: 'x', rating: 'green' }, [t1]: { text: 'x', rating: 'green' } };
    put('sb:' + N, sbv);
    b = (await nc('a1@foth.com', 'GET')).b;
    const foth = b.teams.find(t => t.name === 'Foth'), tan = b.teams.find(t => t.name === 'Tanduo');
    /* kept of the commitments set: Foth 3 of 4 (Cal set none, so he is not
       counted against them), Tanduo 2 of 2. No adjustment for team size. */
    assert.deepStrictEqual([foth.kept, foth.possible, foth.raw, foth.score], [3, 4, 75, 75]);
    assert.deepStrictEqual([tan.kept, tan.possible, tan.raw, tan.score], [2, 2, 100, 100]);
    /* Partly done counts a half; a missed month won back on the next call
       counts as kept, and its rating stays Missed. */
    sbv.commits[m1][t1].rating = 'yellow'; sbv.commits[m1][a2].late = true; put('sb:' + N, sbv);
    b = (await nc('a1@foth.com', 'GET')).b;
    const foth2 = b.teams.find(t => t.name === 'Foth'), tan2 = b.teams.find(t => t.name === 'Tanduo');
    assert.deepStrictEqual([foth2.kept, foth2.possible, foth2.raw], [4, 4, 100]);
    assert.deepStrictEqual([tan2.kept, tan2.possible, tan2.raw], [1.5, 2, 75]);
    const ben = foth2.leaders.find(l => l.idkey === a2), benM1 = ben.months.find(x => x.m === m1);
    assert.deepStrictEqual([benM1.rating, benM1.late], ['red', true]);
    sbv.commits[m1][t1].rating = 'green'; delete sbv.commits[m1][a2].late; put('sb:' + N, sbv);
    /* celebrating: someone else's win, once each, tapped again to take back */
    const cp = []; fn._setCheerPush(async l => { cp.push(l); return l.length; });
    assert.strictEqual((await nc('a1@foth.com', 'POST', { action: 'cheer', id: wid })).b.code, 'own');
    w = await nc('a2@foth.com', 'POST', { action: 'cheer', id: wid });
    assert.deepStrictEqual([w.s, w.b.feed[0].cheers, w.b.feed[0].cheered], [200, 1, true]);
    w = await nc('t1@tanduo.com', 'POST', { action: 'cheer', id: wid });
    assert.deepStrictEqual([w.b.feed[0].cheers, w.b.feed[0].cheered], [2, true]);
    assert.strictEqual((await nc('a1@foth.com', 'GET')).b.feed[0].cheered, false);   // Ann sees the count, not a cheer of her own
    w = await nc('a2@foth.com', 'POST', { action: 'cheer', id: wid });
    assert.deepStrictEqual([w.b.feed[0].cheers, w.b.feed[0].cheered], [1, false]);
    assert.strictEqual((await nc('a2@foth.com', 'POST', { action: 'cheer', id: 'nope' })).s, 404);
    assert.strictEqual(JSON.stringify(val('sb:' + N).wins[0].cheers), JSON.stringify([t1]));
    assert.strictEqual(JSON.stringify(w.b.feed).indexOf('t1-tanduo-com'), -1);    // who cheered is not sent
    /* the win's owner hears about each person who celebrates it, once */
    assert.strictEqual(cp.length, 2);
    assert.deepStrictEqual([cp[0][0].idkey, cp[0][0].tag, /celebrated your win$/.test(cp[0][0].title), cp[0][0].go], [a1, 'jj-cheer', true, 'sbwins:' + N]);
    await nc('a2@foth.com', 'POST', { action: 'cheer', id: wid });                  // celebrated again after taking it back
    assert.strictEqual(cp.length, 2);
    await nc('a2@foth.com', 'POST', { action: 'cheer', id: wid });
    fn._setCheerPush(null);
    /* The call link works with the new design alone: no check-in switch, so
       nothing pops up for anyone. The live full report comes on its view key. */
    const pub = async (m, q) => { const ev = { httpMethod: m, headers: {} };
      if (m === 'GET') ev.queryStringParameters = q; else ev.body = JSON.stringify(q);
      const o = await fn.handler(ev); return { s: o.statusCode, b: JSON.parse(o.body) }; };
    const lk = (await nc('charlie@jadin-jones.com', 'POST', { action: 'call-link' })).b.call;
    assert.ok(lk && lk.token && lk.view);
    assert.strictEqual(val('org:' + N).checkinOn, undefined);
    b = (await nc('a1@foth.com', 'GET')).b;
    assert.deepStrictEqual([b.mode, b.me.pulse.due, b.me.toRate === null || !!b.me.toRate], ['off', false, true]);
    /* last month's commitment scored through the link */
    const s2 = val('sb:' + N); s2.commits[m2][a1].rating = ''; put('sb:' + N, s2);
    let p = await pub('GET', { code: N, t: lk.token, name: 'Ann' });
    assert.strictEqual(p.b.person.last, 'x');
    p = await pub('POST', { code: N, t: lk.token, who: p.b.person.who, name: 'Ann', action: 'rate', rating: 'yellow' });
    assert.deepStrictEqual([p.s, p.b.person.rating], [200, 'yellow']);
    /* the scoring key opens nothing else */
    assert.strictEqual((await pub('GET', { code: N, v: lk.token })).s, 404);
    /* the commitments key sets this month's commitment, and only that */
    assert.ok(lk.set && lk.set.length >= 20 && lk.set !== lk.token && lk.set !== lk.view);
    const s4 = val('sb:' + N); if (s4.commits[b.month]) delete s4.commits[b.month][a1]; put('sb:' + N, s4);
    p = await pub('GET', { code: N, t: lk.set, name: 'Ann' });
    assert.deepStrictEqual([p.s, p.b.mode, p.b.person.commit, p.b.person.last], [200, 'set', '', undefined]);
    const aw = p.b.person.who;
    assert.strictEqual((await pub('POST', { code: N, t: lk.set, who: aw, name: 'Ann', action: 'rate', rating: 'green' })).s, 400);     // cannot score
    assert.strictEqual((await pub('POST', { code: N, t: lk.token, who: aw, name: 'Ann', action: 'commit', text: 'x' })).s, 404);       // its who is for its own key
    assert.strictEqual((await pub('POST', { code: N, t: lk.set, who: aw, name: 'Ann', action: 'commit', text: '  ' })).s, 400);
    assert.strictEqual((await pub('POST', { code: N, t: lk.set, who: aw, name: 'Ben', action: 'commit', text: 'x' })).b.code, 'name');
    p = await pub('POST', { code: N, t: lk.set, who: aw, name: 'ann', action: 'commit', text: '  Call every  customer back same day ' });
    assert.deepStrictEqual([p.s, p.b.person.commit], [200, 'Call every customer back same day']);
    assert.strictEqual((await pub('POST', { code: N, t: lk.set, who: aw, name: 'Ann', action: 'commit', text: 'Again' })).b.code, 'set');   // once
    assert.strictEqual((await nc('a1@foth.com', 'GET')).b.me.commit, 'Call every customer back same day');                                  // on the real board
    assert.strictEqual((await pub('GET', { code: N, v: lk.set })).s, 404);
    assert.strictEqual((await nc('charlie@jadin-jones.com', 'POST', { action: 'call-link' })).b.call.set, lk.set);                        // same all day
    assert.strictEqual((await nc('a1@foth.com', 'GET')).b.call, undefined);                                                                  // leaders never see it
    /* the halfway nudge never goes to a program on the new design */
    const o2 = val('org:' + N); o2.checkinOn = true; put('org:' + N, o2);
    const s3 = val('sb:' + N); s3.commits[b.month] = { [a2]: { text: 'Ben now' } }; put('sb:' + N, s3);
    const sent = []; const due = Date.parse(b.month + '-16T16:00:00Z');
    await fn.nudge(due, async list => { list.forEach(x => sent.push(x.idkey)); return list.length; }, () => 'https://x');
    assert.strictEqual(sent.indexOf(a2), -1);
    o2.sbDesign2 = false; put('org:' + N, o2);
    await fn.nudge(due, async list => { list.forEach(x => sent.push(x.idkey)); return list.length; }, () => 'https://x');
    assert.ok(sent.indexOf(a2) >= 0);                                                                 // it would have, without the new design
    o2.sbDesign2 = true; put('org:' + N, o2);
    assert.strictEqual((await nc('charlie@jadin-jones.com', 'POST', { action: 'ask', what: 'rate' })).b.code, 'no-popups');
    delete o2.checkinOn; put('org:' + N, o2);
  }
  assert.strictEqual((await call('bill@foth.com', 'POST', { action: 'nope' })).s, 403);
  Date.now = real;
  console.log('scoreboard: all checks passed');
})().catch(e => { console.error(e); process.exit(1); });
