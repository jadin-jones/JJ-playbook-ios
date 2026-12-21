/* One profile photo for every group a member is in.
 *
 * The photo lives in each program's own record (resp:CODE:IDKEY.avatar, a
 * small data: URL), so a member in two groups used to set it twice. This
 * copies it across, with the Admin SDK, to the caller's own records only.
 *
 *   { action:'avatar-sync', code, avatar:'data:image/…' }  set it in every group
 *   { action:'avatar-sync', code, avatar:'' }              remove it from every group
 *   { action:'avatar-sync', code }                         catch up: the photo in this group
 *       goes to the groups that have none; if this group has none and another does,
 *       that one comes here. Nothing that is already set is replaced.
 *
 * Answers { ok, avatar, updated }. Only records that already exist and are
 * not revoked are touched, never created; other fields are left alone (merge).
 * The email and idkey are the verified caller's (members.js caller()), never
 * the body's. Twin Thieves programs have no resp: record and are skipped.
 */
const { db } = require('./firebase-admin');
const { allow } = require('./rate-limit');

const COLL = 'jj_playbook';
const MAX = 120000;                                    // a data: URL, ~90 KB
const IMG = /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/;

function parseVal(snap) {
  if (!snap || !snap.exists) return null;
  const raw = snap.get('value');
  if (typeof raw !== 'string') return null;
  try { const v = JSON.parse(raw); return v && typeof v === 'object' ? v : null; } catch (e) { return null; }
}

async function sync(c, code, body, ctx) {
  const reply = ctx.reply;
  const has = typeof body.avatar === 'string';
  const photo = has ? body.avatar : null;
  if (has && photo !== '' && (photo.length > MAX || !IMG.test(photo)))
    return reply(400, { error: 'That photo could not be used', code: 'bad-image' });
  if (!(await allow('avatar-sync', c.email, 60, 3600000)))
    return reply(429, { error: 'Too many photo changes. Try again later.' });

  const mem = await db().collection('members').doc(c.email).get();
  const raw = mem.exists ? mem.get('orgs') : null;
  const codes = (Array.isArray(raw) ? raw : []).filter(x => typeof x === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(x));
  if (codes.indexOf(code) < 0) codes.push(code);

  const col = db().collection(COLL);
  const refs = codes.map(k => col.doc('resp:' + k + ':' + c.idkey));
  const revs = codes.map(k => col.doc('rev:' + k + ':' + c.idkey));
  const [rs, vs] = await Promise.all([db().getAll(...refs), db().getAll(...revs)]);
  const items = codes.map((k, i) => ({ code: k, ref: refs[i], rec: parseVal(rs[i]), revoked: !!parseVal(vs[i]) }))
    .filter(x => x.rec && !x.revoked);
  const here = items.find(x => x.code === code);
  if (!here) return reply(200, { ok: true, avatar: '', updated: 0 });

  let want = photo;                      // '' removes, a string sets, null: catch up
  if (want === null) {
    want = here.rec.avatar || '';
    if (!want) { const other = items.find(x => x.rec.avatar); want = other ? other.rec.avatar : ''; }
  }
  let updated = 0;
  for (const x of items) {
    const cur = x.rec.avatar || '';
    const mustChange = photo === null ? (!cur && !!want) : cur !== want;
    if (!mustChange) continue;
    if (want) x.rec.avatar = want; else delete x.rec.avatar;
    await x.ref.set({ value: JSON.stringify(x.rec) }, { merge: true });
    updated++;
  }
  return reply(200, { ok: true, avatar: want || '', updated });
}

module.exports = { sync, MAX };
