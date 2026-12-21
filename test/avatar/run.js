/* One profile photo for every group (netlify/lib/avatar.js) against an
 * in-memory Firestore. No network.   node test/avatar/run.js
 */
const path = require('path');
const ROOT = path.join(__dirname, '..', '..');
let bad = 0, n = 0;
const ok = (name, cond, extra) => { n++; if (cond) console.log('PASS', name); else { bad++; console.log('FAIL', name, extra || ''); } };

const docs = {};
const key = (c, id) => c + '/' + id;
const snap = (id, d) => ({ id, exists: !!d, get: k => (d ? d[k] : undefined) });
const ref = (c, id) => ({ c, id, get: async () => snap(id, docs[key(c, id)]),
  set: async (v, opt) => { docs[key(c, id)] = opt && opt.merge ? Object.assign({}, docs[key(c, id)] || {}, v) : v; } });
const fakeDb = { collection: c => ({ doc: id => ref(c, id) }), getAll: async (...refs) => refs.map(r => snap(r.id, docs[key(r.c, r.id)])) };
let limited = false;
const stub = (rel, exp) => { const f = require.resolve(path.join(ROOT, rel)); require.cache[f] = { id: f, filename: f, loaded: true, exports: exp }; };
stub('netlify/lib/firebase-admin.js', { db: () => fakeDb, admin: {} });
stub('netlify/lib/rate-limit.js', { allow: async () => !limited });
const avatar = require(path.join(ROOT, 'netlify/lib/avatar.js'));
const ctx = { reply: (statusCode, body) => ({ statusCode, body }) };

const A = 'data:image/jpeg;base64,AAAA', B = 'data:image/png;base64,BBBB';
const resp = (code, extra) => { docs['jj_playbook/resp:' + code + ':ann-a-com'] = { ownerEmail: 'ann@a.com', value: JSON.stringify(Object.assign({ name: 'Ann', email: 'ann@a.com' }, extra || {})) }; };
const av = code => { const d = docs['jj_playbook/resp:' + code + ':ann-a-com']; return d ? (JSON.parse(d.value).avatar || '') : null; };
const ann = { email: 'ann@a.com', idkey: 'ann-a-com' };
const reset = () => { Object.keys(docs).forEach(k => delete docs[k]); docs['members/ann@a.com'] = { orgs: ['G1', 'G2', 'G3', 'GONE'] };
  resp('G1'); resp('G2'); resp('G3'); resp('GONE'); docs['jj_playbook/rev:GONE:ann-a-com'] = { value: JSON.stringify({ email: 'ann@a.com' }) }; };

(async () => {
  reset();
  let r = await avatar.sync(ann, 'G1', { avatar: A }, ctx);
  ok('set: answers ok with the photo', r.statusCode === 200 && r.body.avatar === A && r.body.updated === 3, JSON.stringify(r.body));
  ok('set: every group has it', av('G1') === A && av('G2') === A && av('G3') === A);
  ok('set: a group they were removed from is left alone', av('GONE') === '');
  ok('set: other fields and ownerEmail kept', JSON.parse(docs['jj_playbook/resp:G2:ann-a-com'].value).name === 'Ann' && docs['jj_playbook/resp:G2:ann-a-com'].ownerEmail === 'ann@a.com');

  r = await avatar.sync(ann, 'G2', { avatar: B }, ctx);
  ok('changing the photo replaces it everywhere', av('G1') === B && av('G2') === B && av('G3') === B);

  r = await avatar.sync(ann, 'G3', { avatar: '' }, ctx);
  ok('removing it removes it everywhere', r.body.avatar === '' && av('G1') === '' && av('G2') === '' && av('G3') === '');

  reset(); resp('G1', { avatar: A });
  r = await avatar.sync(ann, 'G1', {}, ctx);
  ok('catch-up: this group\'s photo goes to groups that have none', r.body.avatar === A && av('G2') === A && av('G3') === A && r.body.updated === 2, JSON.stringify(r.body));

  reset(); resp('G3', { avatar: B });
  r = await avatar.sync(ann, 'G1', {}, ctx);
  ok('catch-up: a photo from another group comes here', r.body.avatar === B && av('G1') === B && av('G2') === B);

  reset(); resp('G1', { avatar: A }); resp('G2', { avatar: B });
  r = await avatar.sync(ann, 'G1', {}, ctx);
  ok('catch-up never replaces a photo that is already set', av('G1') === A && av('G2') === B && r.body.updated === 1 /* G3 only */ && av('G3') === A);

  reset();
  r = await avatar.sync(ann, 'G1', {}, ctx);
  ok('catch-up with no photo anywhere: nothing written', r.body.avatar === '' && r.body.updated === 0);

  r = await avatar.sync(ann, 'G1', { avatar: 'http://evil/x.png' }, ctx);
  ok('not an image data URL: refused', r.statusCode === 400);
  r = await avatar.sync(ann, 'G1', { avatar: 'data:image/svg+xml;base64,AAAA' }, ctx);
  ok('svg refused', r.statusCode === 400);
  r = await avatar.sync(ann, 'G1', { avatar: 'data:image/jpeg;base64,' + 'A'.repeat(130000) }, ctx);
  ok('too large: refused', r.statusCode === 400);
  limited = true;
  r = await avatar.sync(ann, 'G1', { avatar: A }, ctx);
  ok('rate limit applies', r.statusCode === 429);
  limited = false;

  reset(); delete docs['jj_playbook/resp:G1:ann-a-com'];
  r = await avatar.sync(ann, 'G1', { avatar: A }, ctx);
  ok('a group without their record: nothing created', r.body.updated === 0 && docs['jj_playbook/resp:G1:ann-a-com'] === undefined);

  const other = { email: 'bob@a.com', idkey: 'bob-a-com' };
  reset(); docs['members/bob@a.com'] = { orgs: ['G1'] }; docs['jj_playbook/resp:G1:bob-a-com'] = { value: JSON.stringify({ name: 'Bob' }) };
  await avatar.sync(other, 'G1', { avatar: B }, ctx);
  ok('only the caller\'s own records change', av('G1') === '' && JSON.parse(docs['jj_playbook/resp:G1:bob-a-com'].value).avatar === B);

  console.log(bad ? bad + ' of ' + n + ' FAILED' : 'avatar: all ' + n + ' checks passed');
  process.exit(bad ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
