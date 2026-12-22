/* Direct messages between two members of one Playbook program.
 *
 * Storage: dms/{CODE__idkeyA__idkeyB} (the two idkeys sorted), one document
 * per pair per program:
 *   { code, idkeys:[a,b], participants:[emailA,emailB], names:{idkey:name},
 *     messages:[{id, from, body, imageUrl, createdAt}], updatedAt,
 *     lastAt, lastFrom, lastBody }
 * Only the server writes it (firestore.rules: write false). The two people in
 * it, and admins, may read it; the Studio's report reads it as an admin.
 *
 * On/off: dmprefs/{email} = { off: bool, updatedAt }. The member writes their
 * own (firestore.rules). Off means they can neither send nor receive: every
 * send checks both people's switch here, so the app cannot get around it.
 *
 * The program must have direct messages turned on (org:CODE dmEnabled, the
 * Studio switch).
 */
const crypto = require('crypto');
const { admin, db } = require('./firebase-admin');
const { allow } = require('./rate-limit');
const { sendMail, missingMailEnv } = require('./mailer');
const { holds } = require('./safety');

const COLL = 'jj_playbook';
const BODY_MAX = 2000;
const IMAGE_MAX = 220000;          // a data: URL, ~160 KB of JPEG
const KEEP = 300;                  // newest messages kept per conversation
const DOC_BUDGET = 850000;         // stay well under Firestore's 1 MiB
const MAIL_GAP = 30 * 60000;       // at most one email per conversation per 30 min

const lower = e => String(e || '').trim().toLowerCase();
const str = t => (typeof t === 'string' ? t : '');

function parseVal(snap) {
  if (!snap || !snap.exists) return null;
  const raw = snap.get('value');
  if (typeof raw !== 'string') return null;
  try { const v = JSON.parse(raw); return v && typeof v === 'object' ? v : null; } catch (e) { return null; }
}

const convId = (code, a, b) => code + '__' + [a, b].sort().join('__');
const firstName = n => String(n || '').trim().split(/\s+/)[0] || 'They';

async function isOff(email) {
  if (!email) return false;
  const s = await db().collection('dmprefs').doc(email).get();
  return !!(s.exists && s.get('off') === true);
}

/* Each member's switch, for the Members list: { email: true } when off. */
async function offMap(emails) {
  const list = Array.from(new Set(emails.map(lower).filter(Boolean)));
  const out = {};
  for (let i = 0; i < list.length; i += 100) {
    const refs = list.slice(i, i + 100).map(e => db().collection('dmprefs').doc(e));
    const snaps = await db().getAll(...refs);
    snaps.forEach((s, k) => { if (s.exists && s.get('off') === true) out[list[i + k]] = true; });
  }
  return out;
}

/* Trim the oldest messages until the list fits both caps. */
function fit(msgs) {
  let out = msgs.slice(-KEEP);
  while (out.length > 1 && JSON.stringify(out).length > DOC_BUDGET) out = out.slice(1);
  return out;
}

/* The recipient's devices: push:CODE:idkey, and the older push:idkey. */
async function tokensOf(code, idkey) {
  const col = db().collection(COLL);
  const snaps = await Promise.all([col.doc('push:' + code + ':' + idkey).get(), col.doc('push:' + idkey).get()]);
  const t = new Set();
  snaps.forEach(s => { const p = parseVal(s); if (p && typeof p.token === 'string' && p.token) t.add(p.token); });
  return Array.from(t);
}

async function notify(code, to, fromName, body, siteUrl, fromIdkey) {
  try {
    const tokens = await tokensOf(code, to);
    if (!tokens.length) return 0;
    const go = 'dm:' + code + ':' + fromIdkey;
    const link = String(siteUrl || '').replace(/\/+$/, '') + '/?go=' + encodeURIComponent(go);
    const title = fromName + ' sent you a message';
    const text = String(body || 'Sent a photo').slice(0, 160);
    const res = await admin.messaging().sendEachForMulticast({
      tokens,
      notification: { title, body: text },
      data: { url: link, go },
      webpush: {
        notification: { title, body: text, icon: '/assets/icon-192.png', badge: '/assets/icon-192.png', tag: 'jj-dm-' + fromIdkey },
        fcmOptions: link.indexOf('https://') === 0 ? { link } : undefined,
        data: { url: link, go }
      }
    });
    return res.successCount || 0;
  } catch (e) {
    console.error('dm notify', e && (e.code || e.message));
    return 0;
  }
}

const esc = t => String(t == null ? '' : t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/* The email: who sent it and a button to open it. Never the message
   itself, so nothing private sits in an inbox. */
function mailFor({ fromName, toName, orgName, link, site }) {
  const NAVY = '#033266', LIME = '#D9E244', INK = '#1D2B3A', MUTE = '#6B7A8C', PAGE = '#F4F6F9';
  const FONT = 'Montserrat,Arial,Helvetica,sans-serif';
  const home = String(site || 'https://playbook.jadin-jones.com').replace(/\/+$/, '');
  const subject = fromName + ' sent you a direct message';
  const lead = fromName + (orgName ? ' (' + orgName + ')' : '') + ' sent you a direct message on the Playbook.';
  const hi = 'Hi ' + (String(toName || '').split(/\s+/)[0] || 'there') + ',';
  const foot = "Don't want direct messages? Turn them off in My Profile.";
  const text = [hi, '', lead, '', 'Read and reply:', link, '', foot, '', 'Jadin | Jones Team'].join('\n');
  const html = '<!doctype html><html lang="en"><head><meta charset="utf-8">'
    + '<meta name="viewport" content="width=device-width,initial-scale=1"><title>' + esc(subject) + '</title></head>'
    + '<body style="margin:0;padding:0;background:' + PAGE + '">'
    + '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="' + PAGE + '"><tr><td align="center" style="padding:28px 12px">'
    + '<table role="presentation" width="520" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:520px">'
    + '<tr><td align="center" bgcolor="' + NAVY + '" style="background:' + NAVY + ';padding:22px 24px">'
    + '<img src="' + esc(home) + '/assets/jj-lockup.png" width="150" alt="JADIN | JONES" style="display:block;width:150px;max-width:100%;height:auto;border:0;margin:0 auto;font-family:' + FONT + ';font-size:14px;font-weight:800;color:#FFFFFF">'
    + '</td></tr>'
    + '<tr><td align="center" bgcolor="#FFFFFF" style="background:#FFFFFF;padding:40px 36px 28px">'
    + '<div style="font-family:' + FONT + ';font-size:11px;font-weight:600;letter-spacing:0.2em;text-transform:uppercase;color:' + MUTE + '">Direct message</div>'
    + '<h1 style="margin:12px 0 0;font-family:' + FONT + ';font-size:26px;line-height:1.25;font-weight:800;color:' + NAVY + '">' + esc(fromName) + ' sent you a message</h1>'
    + '<p style="margin:12px 0 28px;font-family:' + FONT + ';font-size:15px;line-height:1.5;color:' + INK + '">' + esc(lead) + '</p>'
    + '<table role="presentation" cellpadding="0" cellspacing="0" border="0" align="center"><tr><td bgcolor="' + LIME + '" style="background:' + LIME + '">'
    + '<a href="' + esc(link) + '" style="display:inline-block;padding:15px 34px;font-family:' + FONT + ';font-size:14px;font-weight:800;color:' + NAVY + ';text-decoration:none">Read and reply</a>'
    + '</td></tr></table>'
    + '<p style="margin:24px 0 0;font-family:' + FONT + ';font-size:12px;line-height:1.5;color:' + MUTE + '">' + esc(foot) + '</p>'
    + '</td></tr>'
    + '<tr><td align="center" style="padding:16px 24px 0"><p style="margin:0;font-family:' + FONT + ';font-size:12px;line-height:1.7;color:' + MUTE + '">Jadin | Jones Team</p></td></tr>'
    + '</table></td></tr></table></body></html>';
  return { subject, text, html };
}

async function emailRecipient({ to, toName, fromName, orgName, code, fromIdkey, site }) {
  if (missingMailEnv().length) { console.log('dm email skipped: mail not configured'); return false; }
  const home = String(site || 'https://playbook.jadin-jones.com').replace(/\/+$/, '');
  const link = home + '/?go=' + encodeURIComponent('dm:' + code + ':' + fromIdkey);
  const mail = mailFor({ fromName, toName, orgName, link, site: home });
  try {
    await Promise.race([
      sendMail({ to, subject: mail.subject, text: mail.text, html: mail.html, replyTo: 'charlie@jadin-jones.com', fromName: 'Jadin | Jones Team' }),
      new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 8000))
    ]);
    return true;
  } catch (e) { console.error('dm email', e && e.message); return false; }
}

/* POST { action:'dm-send', code, to, body, imageUrl }
   c: the verified caller from members.js (email, idkey, isAdmin, org, own). */
async function send(c, code, body, ctx) {
  const { reply, revokedIn, siteUrl } = ctx;
  if (!c.org || c.org.dmEnabled !== true)
    return reply(403, { error: 'Direct messages are not turned on for this group', code: 'dm-disabled' });
  /* Admins (Jadin | Jones) may message a member even without a record of
     their own in the group. */
  if ((!c.own || !c.own.name) && !c.isAdmin) return reply(403, { error: 'Only members of this group can send direct messages', code: 'not-member' });
  const to = String(body.to || '');
  if (!/^[a-z0-9_-]{1,60}$/.test(to) || to === '__preview__' || /^sample-/.test(to))
    return reply(400, { error: 'Choose someone to message', code: 'bad-to' });
  if (to === c.idkey) return reply(400, { error: 'You cannot message yourself', code: 'self' });
  const text = str(body.body).trim();
  const pic = str(body.imageUrl);
  if (!text && !pic) return reply(400, { error: 'Type a message', code: 'empty' });
  if (text.length > BODY_MAX) return reply(400, { error: 'Keep it under ' + BODY_MAX + ' characters', code: 'too-long' });
  if (pic && (!/^data:image\/(jpeg|png);base64,[A-Za-z0-9+/=]+$/.test(pic) || pic.length > IMAGE_MAX))
    return reply(400, { error: 'That photo is too large to send', code: 'bad-image' });

  const col = db().collection(COLL);
  const tSnap = await col.doc('resp:' + code + ':' + to).get();
  const target = parseVal(tSnap);
  const tEmail = lower(tSnap.exists ? tSnap.get('ownerEmail') : '') || lower(target && target.email);
  if (!target || !target.name || !tEmail) return reply(404, { error: 'That person is not in this group', code: 'no-target' });
  const revoked = await revokedIn(code);
  if (revoked(to, tEmail)) return reply(404, { error: 'That person is not in this group', code: 'no-target' });
  const tMem = await db().collection('members').doc(tEmail).get();
  const tOrgs = tMem.exists ? tMem.get('orgs') : null;
  if (!Array.isArray(tOrgs) || tOrgs.indexOf(code) < 0) return reply(404, { error: 'That person is not in this group', code: 'no-target' });

  /* Either person may have blocked the other (resp.blocked on their own record). */
  if (holds(c.own && c.own.blocked, to))
    return reply(403, { error: 'You blocked this person. Unblock them in My Profile to message them.', code: 'i-blocked' });
  if (holds(target.blocked, c.idkey))
    return reply(403, { error: 'You cannot message this person.', code: 'blocked' });

  const [meOff, themOff] = await Promise.all([isOff(c.email), isOff(tEmail)]);
  if (meOff) return reply(403, { error: 'Your direct messages are off. Turn them on in My Profile to send.', code: 'me-off' });
  if (themOff) return reply(403, { error: firstName(target.name) + ' has turned off direct messages', code: 'them-off' });

  if (!(await allow('dm-send', c.email, 120, 3600000)))
    return reply(429, { error: 'You have sent a lot of messages in the last hour. Try again a little later.', code: 'rate' });

  const myName = String((c.own && c.own.name) || 'Jadin | Jones Team').trim();
  const msg = { id: crypto.randomBytes(6).toString('hex'), from: c.idkey, body: text, imageUrl: pic || null, createdAt: Date.now() };
  const id = convId(code, c.idkey, to);
  const ref = db().collection('dms').doc(id);
  let mailNow = false;
  await db().runTransaction(async tx => {
    const s = await tx.get(ref);
    const d = s.exists ? s.data() : {};
    /* Email the recipient, but not for every line of a back-and-forth: the
       first message, then again only after 30 quiet minutes. */
    const mailedAt = Object.assign({}, d.mailedAt && typeof d.mailedAt === 'object' ? d.mailedAt : {});
    mailNow = !(mailedAt[to] && msg.createdAt - mailedAt[to] < MAIL_GAP);
    if (mailNow) mailedAt[to] = msg.createdAt;
    const messages = fit((Array.isArray(d.messages) ? d.messages : []).concat([msg]));
    const pair = [[c.idkey, c.email, myName], [to, tEmail, String(target.name).trim()]].sort((x, y) => (x[0] < y[0] ? -1 : 1));
    tx.set(ref, {
      code,
      idkeys: pair.map(p => p[0]),
      participants: pair.map(p => p[1]),
      names: { [pair[0][0]]: pair[0][2], [pair[1][0]]: pair[1][2] },
      messages,
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      lastAt: msg.createdAt,
      lastFrom: c.idkey,
      lastBody: text ? text.slice(0, 140) : 'Photo',
      mailedAt,
      /* Who has read up to when (ms, per idkey). Sending counts as reading. */
      seenAt: Object.assign({}, d.seenAt && typeof d.seenAt === 'object' ? d.seenAt : {}, { [c.idkey]: msg.createdAt })
    });
  });
  /* Sending ends "typing" at once, so the dots never outlive the message. */
  await clearTyping(id, c.idkey);
  await Promise.all([
    notify(code, to, firstName(myName), text, siteUrl, c.idkey),
    mailNow ? emailRecipient({ to: tEmail, toName: target.name, fromName: myName, orgName: str(c.org.name),
      code, fromIdkey: c.idkey, site: ctx.mailSite || siteUrl }) : Promise.resolve(false)
  ]);
  return reply(200, { ok: true, id, message: msg });
}

/* "Name is typing" for direct messages: dmtyping/{convId} = { code, idkeys,
   t:{idkey: ms}, names:{idkey: first name} }. Server-written only (no rule
   for it, so the app cannot touch it). t 0 means stopped. The app times each
   person from when it saw t change, so clocks do not matter. */
async function clearTyping(id, idkey) {
  try { await db().collection('dmtyping').doc(id).set({ t: { [idkey]: 0 } }, { merge: true }); }
  catch (e) { console.error('dm typing clear', e && e.message); }
}

/* POST { action:'dm-typing', code, to, on }. Always answers ok: a person who
   is blocked, switched off, or not in the group learns nothing from it. */
async function typing(c, code, body, ctx) {
  const { reply } = ctx;
  const quiet = () => reply(200, { ok: true });
  if (!c.org || c.org.dmEnabled !== true) return quiet();
  if ((!c.own || !c.own.name) && !c.isAdmin) return quiet();
  const to = String(body.to || '');
  if (!/^[a-z0-9_-]{1,60}$/.test(to) || to === '__preview__' || /^sample-/.test(to) || to === c.idkey)
    return reply(400, { error: 'Bad request', code: 'bad-to' });
  const id = convId(code, c.idkey, to);
  if (body.on !== true) { await clearTyping(id, c.idkey); return quiet(); }
  const tSnap = await db().collection(COLL).doc('resp:' + code + ':' + to).get();
  const target = parseVal(tSnap);
  const tEmail = lower(tSnap.exists ? tSnap.get('ownerEmail') : '') || lower(target && target.email);
  if (!target || !target.name || !tEmail) return quiet();
  if (holds(c.own && c.own.blocked, to) || holds(target.blocked, c.idkey)) return quiet();
  const [meOff, themOff] = await Promise.all([isOff(c.email), isOff(tEmail)]);
  if (meOff || themOff) return quiet();
  const myName = String((c.own && c.own.name) || 'Jadin | Jones Team').trim();
  await db().collection('dmtyping').doc(id).set({
    code, idkeys: [c.idkey, to].sort(), t: { [c.idkey]: Date.now() }, names: { [c.idkey]: firstName(myName) }
  }, { merge: true });
  return quiet();
}

/* POST { action:'dm-seen', code, to }: "I have opened this conversation".
   Stamps the caller's read time on the pair's conversation. Always answers
   ok, and writes nothing when either person has blocked the other or the
   conversation does not exist, so a receipt never leaks past a block. */
async function seen(c, code, body, ctx) {
  const { reply } = ctx;
  const quiet = () => reply(200, { ok: true });
  if (!c.org || c.org.dmEnabled !== true) return quiet();
  const to = String(body.to || '');
  if (!/^[a-z0-9_-]{1,60}$/.test(to) || to === '__preview__' || /^sample-/.test(to) || to === c.idkey)
    return reply(400, { error: 'Bad request', code: 'bad-to' });
  const id = convId(code, c.idkey, to);
  const ref = db().collection('dms').doc(id);
  const s = await ref.get();
  if (!s.exists) return quiet();
  const d = s.data() || {};
  if (d.code !== code || !Array.isArray(d.participants) || d.participants.indexOf(c.email) < 0) return quiet();
  const tSnap = await db().collection(COLL).doc('resp:' + code + ':' + to).get();
  const target = parseVal(tSnap);
  if (holds(c.own && c.own.blocked, to) || holds(target && target.blocked, c.idkey)) return quiet();
  await ref.set({ seenAt: { [c.idkey]: Date.now() } }, { merge: true });
  return quiet();
}

/* POST { action:'dm-delete', code, id, msgId }: the person who wrote it, or
   an admin (the Studio report). Removes that one message. */
async function remove(c, code, body, ctx) {
  const { reply } = ctx;
  const id = String(body.id || '');
  const msgId = String(body.msgId || '');
  if (id.indexOf(code + '__') !== 0 || !/^[A-Za-z0-9_-]{1,200}$/.test(id) || !/^[a-f0-9]{6,32}$/.test(msgId))
    return reply(400, { error: 'Bad message', code: 'bad-id' });
  const ref = db().collection('dms').doc(id);
  return db().runTransaction(async tx => {
    const s = await tx.get(ref);
    if (!s.exists) return reply(404, { error: 'That conversation is gone', code: 'gone' });
    const d = s.data();
    const msgs = Array.isArray(d.messages) ? d.messages : [];
    const m = msgs.find(x => x && x.id === msgId);
    if (!m) return reply(404, { error: 'That message is gone', code: 'gone' });
    if (!c.isAdmin && m.from !== c.idkey) return reply(403, { error: 'You can only delete your own messages', code: 'not-yours' });
    const rest = msgs.filter(x => x && x.id !== msgId);
    const last = rest[rest.length - 1];
    tx.update(ref, {
      messages: rest,
      lastAt: last ? last.createdAt : 0,
      lastFrom: last ? last.from : '',
      lastBody: last ? (last.body ? String(last.body).slice(0, 140) : 'Photo') : ''
    });
    console.log('dm delete', code, c.isAdmin ? 'admin' : 'author');
    return reply(200, { ok: true });
  });
}

/* The writer changes the words of their own message. Only the author, never
   an admin (an admin can delete, not put words in someone's mouth). The other
   person sees it marked "edited". A message that is only a photo has no words
   to change, and a text message cannot be edited down to nothing. */
async function edit(c, code, body, ctx) {
  const { reply } = ctx;
  const id = String(body.id || '');
  const msgId = String(body.msgId || '');
  const text = str(body.text).trim();
  if (id.indexOf(code + '__') !== 0 || !/^[A-Za-z0-9_-]{1,200}$/.test(id) || !/^[a-f0-9]{6,32}$/.test(msgId))
    return reply(400, { error: 'Bad message', code: 'bad-id' });
  if (text.length > BODY_MAX) return reply(400, { error: 'Keep it under ' + BODY_MAX + ' characters', code: 'too-long' });
  const ref = db().collection('dms').doc(id);
  return db().runTransaction(async tx => {
    const s = await tx.get(ref);
    if (!s.exists) return reply(404, { error: 'That conversation is gone', code: 'gone' });
    const d = s.data();
    if (!Array.isArray(d.idkeys) || d.idkeys.indexOf(c.idkey) < 0)
      return reply(403, { error: 'You can only edit your own messages', code: 'not-yours' });
    const msgs = Array.isArray(d.messages) ? d.messages : [];
    const k = msgs.findIndex(x => x && x.id === msgId);
    if (k < 0) return reply(404, { error: 'That message is gone', code: 'gone' });
    const m = msgs[k];
    if (m.from !== c.idkey) return reply(403, { error: 'You can only edit your own messages', code: 'not-yours' });
    if (!text && !m.imageUrl) return reply(400, { error: 'Type something, or delete the message', code: 'empty' });
    if (text === String(m.body || '').trim()) return reply(200, { ok: true, message: m });
    const now = Date.now();
    const next = Object.assign({}, m, { body: text, editedAt: now });
    const list = msgs.slice(); list[k] = next;
    const upd = { messages: list };
    if (k === list.length - 1) upd.lastBody = text ? text.slice(0, 140) : 'Photo';
    tx.update(ref, upd);
    return reply(200, { ok: true, message: next });
  });
}

/* What the app gets for one conversation: never the other person's email
   or the email throttle. */
function forApp(id, d) {
  return { id, code: d.code, idkeys: Array.isArray(d.idkeys) ? d.idkeys : [], names: d.names || {},
    messages: Array.isArray(d.messages) ? d.messages : [], lastAt: d.lastAt || 0,
    seen: d.seenAt && typeof d.seenAt === 'object' ? d.seenAt : {},
    lastFrom: d.lastFrom || '', lastBody: d.lastBody || '' };
}

/* GET /api/members?code=CODE&dm=list: the caller's conversations in this
   group and their own switch. Read here (Admin SDK) so the app needs no
   Firestore rules for dms/ or dmprefs/. */
async function list(c, code, ctx) {
  const { reply } = ctx;
  const on = !!(c.org && c.org.dmEnabled === true);
  const off = await isOff(c.email);
  if (!on) return reply(200, { ok: true, dm: false, off, convs: [] });
  const q = await db().collection('dms').where('participants', 'array-contains', c.email).get();
  const convs = q.docs.map(d => ({ id: d.id, data: d.data() || {} }))
    .filter(x => x.data.code === code).map(x => forApp(x.id, x.data))
    .sort((a, b) => (b.lastAt || 0) - (a.lastAt || 0));
  /* Who is typing to the caller right now: { theirIdkey: { t, n } }. The
     filter is on idkeys alone (no composite index); the program is checked here. */
  const typing = {};
  try {
    const tq = await db().collection('dmtyping').where('idkeys', 'array-contains', c.idkey).get();
    tq.docs.forEach(d => {
      const x = d.data() || {};
      if (x.code !== code) return;
      const other = (Array.isArray(x.idkeys) ? x.idkeys : []).find(k => k !== c.idkey);
      const t = other && x.t && x.t[other];
      if (t) typing[other] = { t, n: String((x.names && x.names[other]) || '') };
    });
  } catch (e) { console.error('dm typing read', e && e.message); }
  return reply(200, { ok: true, dm: true, off, convs, typing });
}

/* POST { action:'dm-pref', off }: the caller's own switch. */
async function setPref(c, code, body, ctx) {
  const { reply } = ctx;
  if (typeof body.off !== 'boolean') return reply(400, { error: 'Bad setting', code: 'bad-pref' });
  await db().collection('dmprefs').doc(c.email).set({ off: body.off, updatedAt: Date.now() });
  return reply(200, { ok: true, off: body.off });
}

/* POST { action:'dm-report' }: admins only. Every conversation in the group. */
async function report(c, code, body, ctx) {
  const { reply } = ctx;
  if (!c.isAdmin) return reply(403, { error: 'Only admins can see the report', code: 'not-admin' });
  const q = await db().collection('dms').where('code', '==', code).get();
  return reply(200, { ok: true, convs: q.docs.map(d => forApp(d.id, d.data() || {})) });
}

module.exports = { send, edit, typing, seen, remove, list, setPref, report, offMap, convId, fit, mailFor, BODY_MAX, MAIL_GAP };
