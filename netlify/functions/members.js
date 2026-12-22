/* The people in a program, for a member of it.
 *
 * V3 lets a member read only their own resp: record, so the app can no
 * longer list resp:CODE:* itself. This does it with the Admin SDK after
 * checking the caller belongs to the program, and returns only what the
 * app's views use: never anyone's answers.
 *
 * GET /api/members?code=CODE
 *   Authorization: Bearer <Firebase ID token>
 *
 * The caller's email comes from the verified token. They must:
 *   - have a verified email, and for a Microsoft sign-in a confirmed
 *     mailbox (msVerified, as /api/join requires);
 *   - have CODE in members/{email}.orgs, a resp:CODE:<slug(email)> record,
 *     and no rev:CODE:<slug(email)>.
 * Admins (not through Microsoft) may ask for any program.
 * Any failed check or read refuses; nothing is returned on a guess.
 *
 * Returns { ok, code, lead, members: [...] }, leaving out the caller,
 * revoked people, __preview__/sample records and records with no name. Each
 * member has: idkey, code, name, avatar, loc {lat,lng,city,region} when they
 * shared it, goals with only shared evidence, and progress as submittedAt
 * only. Program leads (their email in org:CODE's leads list) and admins also
 * get what the org dashboard counts: store, dept, email, lastSeenAt,
 * assessments {ts,total,scores}, tools history {ts,date,num,total},
 * peerRounds {token,openedAt}, and peerAgg for their newest peer round:
 * { token, n, avg } (score averages only; no comments, no one's answers).
 *
 * POST /api/members  { action, code, ... }  (same caller checks)
 *   'evidence'    { idkey, goalId, text }: add what the caller saw to a
 *                 colleague's open goal (V3 lets no member write another's
 *                 record). Only that entry is added, marked share, byName
 *                 (the caller's first name) and byId (their idkey).
 *   'team-round'  { token }: set org:CODE's teamRound to a team round the
 *                 caller owns (members may not write org:CODE).
 *   'dm-send'     { to, body, imageUrl }: a direct message to another member
 *   'dm-typing'   { to, on }: tell that person you are (or stopped) typing
 *   'dm-seen'     { to }: stamp that you have opened the conversation (read receipt)
 *   'avatar-sync' { avatar? }: your profile photo to all your groups (netlify/lib/avatar.js)
 *                 of the program (netlify/lib/dm.js). Refused when the group
 *                 has direct messages off, or either person has switched
 *                 theirs off (dmprefs/{email}).
 *   'dm-edit'     { id, msgId, text }: the writer changes the words of their own message.
 *   'dm-delete'   { id, msgId }: the writer's own message, or any for admins.
 *   'dm-pref'     { off }: the caller's own direct-messages switch.
 *   'dm-report'   admins only: every conversation in the program (Studio).
 *   'report'      { kind:'chat'|'dm', msgId, id, reason }: report a message to the
 *                 admins (netlify/lib/safety.js); saved in reports/ and emailed.
 * GET /api/members?code=CODE&dm=list: the caller's conversations and switch.
 *   'remove-access' { idkey, emails }: admins only. Studio's Remove: takes
 *                 CODE out of members/{email}.orgs for every address the
 *                 person's access could be under, and reads each back. The app
 *                 may not write members/ under any version of the rules.
 *
 * Env: FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL, FIREBASE_PRIVATE_KEY
 * (see netlify/lib/firebase-admin.js).
 */
const { admin, db, auth, missingEnv, tokenFailure } = require('../lib/firebase-admin');
const { isMicrosoft, isConfirmed } = require('../lib/ms-verify');
const { withCors } = require('../lib/http');
const { ADMINS } = require('../lib/admins');
const dm = require('../lib/dm');
const avatar = require('../lib/avatar');
const safety = require('../lib/safety');

const COLL = 'jj_playbook';

const HDR = {
  'Content-Type': 'application/json',
  'Cache-Control': 'no-store'
};
const reply = (statusCode, body) => ({ statusCode, headers: HDR, body: JSON.stringify(body) });

// Same helpers as the app and /api/join, character for character.
const cleanCode = s => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12);
const slug = s => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
const lower = e => String(e || '').trim().toLowerCase();

function parseVal(snap) {
  if (!snap || !snap.exists) return null;
  const raw = snap.get('value');
  if (typeof raw !== 'string') return null;
  try { const v = JSON.parse(raw); return v && typeof v === 'object' ? v : null; } catch (e) { return null; }
}
const num = n => (typeof n === 'number' && isFinite(n) ? n : undefined);
const str = t => (typeof t === 'string' ? t : '');
const arr = a => (Array.isArray(a) ? a : []);

async function prefix(p) {
  const FP = admin.firestore.FieldPath.documentId();
  const snap = await db().collection(COLL).where(FP, '>=', p).where(FP, '<', p + '').get();
  return snap.docs;
}

/* What every member of the program may see of a colleague. */
function forMember(r, code) {
  const o = { idkey: r.idkey, code, name: str(r.name), avatar: str(r.avatar) };
  const L = r.loc;
  if (L && num(L.lat) !== undefined && num(L.lng) !== undefined)
    o.loc = { lat: L.lat, lng: L.lng, city: str(L.city), region: str(L.region) };
  o.goals = arr(r.goals).filter(g => g && typeof g === 'object').map(g => ({
    id: g.id, beliefId: g.beliefId, to: g.to, rep: str(g.rep), closed: !!g.closed,
    evidence: arr(g.evidence).filter(e => e && e.share !== false).map(e => ({ ts: num(e.ts), text: str(e.text) }))
  }));
  o.progress = {};
  const P = r.progress && typeof r.progress === 'object' ? r.progress : {};
  Object.keys(P).forEach(k => { const p = P[k]; if (p && p.submittedAt) o.progress[k] = { submittedAt: p.submittedAt }; });
  return o;
}

/* What the org dashboard adds for a program lead. */
function forLead(o, r) {
  o.store = str(r.store); o.dept = str(r.dept); o.email = lower(r.email); o.lastSeenAt = num(r.lastSeenAt) || 0;
  o.assessments = arr(r.assessments).filter(a => a && typeof a === 'object')
    .map(a => ({ ts: num(a.ts), total: num(a.total), scores: a.scores && typeof a.scores === 'object' ? a.scores : {} }));
  o.tools = {};
  const T = r.tools && typeof r.tools === 'object' ? r.tools : {};
  Object.keys(T).forEach(k => {
    o.tools[k] = { history: arr(T[k] && T[k].history).filter(h => h && typeof h === 'object')
      .map(h => ({ ts: num(h.ts), date: h.date, num: num(h.num), total: num(h.total) })) };
  });
  o.peerRounds = arr(r.peerRounds).filter(p => p && p.token).map(p => ({ token: String(p.token), openedAt: num(p.openedAt) || 0 }));
  return o;
}

/* Score averages of a peer round's responses, the part the dashboard uses. */
function aggregate(doc) {
  const rs = arr(doc && doc.responses);
  const sums = {}, counts = {};
  rs.forEach(x => {
    const sc = x && x.scores && typeof x.scores === 'object' ? x.scores : {};
    Object.keys(sc).forEach(k => { if (typeof sc[k] === 'number' && isFinite(sc[k])) { sums[k] = (sums[k] || 0) + sc[k]; counts[k] = (counts[k] || 0) + 1; } });
  });
  const avg = {};
  Object.keys(sums).forEach(k => { avg[k] = sums[k] / counts[k]; });
  return { n: rs.length, avg };
}

async function peerDoc(code, token) {
  const col = db().collection(COLL);
  const d = parseVal(await col.doc('peer:' + code + ':' + token).get());
  return d || parseVal(await col.doc('peer:' + token).get());
}

/* Who is calling, and may they act in program CODE? Returns
   { email, idkey, isAdmin, org, own } or { refuse: reply }. */
async function caller(event, code) {
  const h = event.headers || {};
  const m = /^Bearer\s+(.+)$/i.exec(h.authorization || h.Authorization || '');
  if (!m) return { refuse: reply(401, { error: 'Sign in first' }) };
  let tok;
  try { tok = await auth().verifyIdToken(m[1], true); }
  catch (e) { const f = tokenFailure(e); return { refuse: reply(f.status, { error: f.error, code: f.code }) }; }
  const email = lower(tok.email);
  if (!email) return { refuse: reply(403, { error: 'Your account has no email address' }) };
  if (tok.email_verified !== true) return { refuse: reply(403, { error: 'Verify your email address first', code: 'unverified' }) };
  if (!code) return { refuse: reply(400, { error: 'No program code' }) };

  const ms = isMicrosoft(tok);
  if (ms && !(await isConfirmed(tok.uid, email)))
    return { refuse: reply(403, { error: 'Confirm your email address first', code: 'ms-verify' }) };
  const isAdmin = ADMINS.indexOf(email) >= 0 && !ms;
  const idkey = slug(email);
  const col = db().collection(COLL);
  const [orgSnap, memberSnap, ownSnap, ownRev] = await Promise.all([
    col.doc('org:' + code).get(),
    db().collection('members').doc(email).get(),
    col.doc('resp:' + code + ':' + idkey).get(),
    col.doc('rev:' + code + ':' + idkey).get()
  ]);
  const org = parseVal(orgSnap), own = parseVal(ownSnap);
  if (!org) return { refuse: reply(404, { error: 'No program found for ' + code, code: 'no-program' }) };
  if (!isAdmin) {
    const orgs = memberSnap.exists ? memberSnap.get('orgs') : null;
    if (!Array.isArray(orgs) || orgs.indexOf(code) < 0 || !own)
      return { refuse: reply(403, { error: 'You are not in this program', code: 'not-member' }) };
    if (parseVal(ownRev)) return { refuse: reply(403, { error: 'Your access to this program has ended', code: 'revoked' }) };
  }
  return { email, idkey, isAdmin, org, own };
}

/* Revoked in this program: a tombstone for their idkey, or their address
   listed in any tombstone. */
async function revokedIn(code) {
  const keys = new Set(), emails = new Set();
  (await prefix('rev:' + code + ':')).forEach(d => {
    const v = parseVal(d); if (!v) return;
    keys.add(d.id.split(':')[2]);
    [v.email].concat(arr(v.emails)).map(lower).filter(Boolean).forEach(e => emails.add(e));
  });
  return (idkey, email) => keys.has(idkey) || (!!email && emails.has(lower(email)));
}

/* GET: the other members. */
async function list(c, code) {
  const leads = Array.isArray(c.org.leads) ? c.org.leads.map(lower) : [];
  const lead = c.isAdmin || leads.indexOf(c.email) >= 0;
  const revoked = await revokedIn(code);
  const out = [];
  const emailOf = {};
  for (const d of await prefix('resp:' + code + ':')) {
    const parts = d.id.split(':');
    if (parts.length !== 3) continue;
    const r = parseVal(d);
    const k = parts[2];
    if (!r || !r.name || k === c.idkey || k === '__preview__' || /^sample-/.test(k)) continue;
    if (revoked(k, r.email)) continue;
    r.idkey = k;
    emailOf[k] = lower(d.get('ownerEmail')) || lower(r.email);
    const o = forMember(r, code);
    if (lead) forLead(o, r);
    out.push(o);
  }
  // Leads: each member's newest peer round, read side by side.
  if (lead) await Promise.all(out.map(async o => {
    const newest = o.peerRounds.slice().sort((a, b) => b.openedAt - a.openedAt)[0];
    o.peerAgg = null;
    if (!newest) return;
    const pd = await peerDoc(code, newest.token);
    if (pd) o.peerAgg = Object.assign({ token: newest.token }, aggregate(pd));
  }));
  out.sort((a, b) => a.name.localeCompare(b.name));
  /* Direct messages: who has theirs switched off (dmprefs), so the app can
     say so before anyone tries. Nothing else of the switch is shared. */
  if (c.org && c.org.dmEnabled === true) {
    try {
      const off = await dm.offMap(Object.keys(emailOf).map(k => emailOf[k]));
      out.forEach(o => { o.dmOff = !!off[emailOf[o.idkey]]; });
    } catch (e) { console.error('members dmOff', e && e.code); }
  }
  return reply(200, { ok: true, code, lead, dm: !!(c.org && c.org.dmEnabled === true), members: out });
}

/* POST { action: 'evidence', code, idkey, goalId, text }: what the caller saw
   a colleague do, added to one of that colleague's open goals. V3 lets no
   member write another's record, so it is added here, and only this. */
const EVIDENCE_MAX = 1000, EVIDENCE_PER_GOAL = 500;
async function addEvidence(c, code, body) {
  const target = String(body.idkey || '');
  const text = String(body.text || '').trim();
  if (!target || target === c.idkey) return reply(400, { error: 'Choose a colleague' });
  if (!text) return reply(400, { error: 'Write what you saw' });
  if (text.length > EVIDENCE_MAX) return reply(400, { error: 'Keep it under ' + EVIDENCE_MAX + ' characters' });
  if (target === '__preview__' || /^sample-/.test(target)) return reply(400, { error: 'That is a sample record' });
  const revoked = await revokedIn(code);
  const ref = db().collection(COLL).doc('resp:' + code + ':' + target);
  const byName = String((c.own && c.own.name) || 'A colleague').trim().split(/\s+/)[0] || 'A colleague';
  return db().runTransaction(async tx => {
    const snap = await tx.get(ref);
    const rec = parseVal(snap);
    if (!rec || revoked(target, rec.email)) return reply(404, { error: 'Could not reach that record' });
    const g = arr(rec.goals).find(x => x && x.id === body.goalId);
    if (!g || g.closed) return reply(409, { error: 'That goal is no longer open' });
    const ev = arr(g.evidence);
    if (ev.length >= EVIDENCE_PER_GOAL) return reply(409, { error: 'That goal has no room for more' });
    g.evidence = ev.concat([{ ts: Date.now(), text, share: true, byName, byId: c.idkey }]);
    tx.update(ref, { value: JSON.stringify(rec) });
    return reply(200, { ok: true });
  });
}

/* POST { action: 'remove-access', code, idkey, emails }: admins only (not
   through Microsoft; see caller). The addresses are the ones Studio sends plus
   the record's own ownerEmail and inner email, so a stale roster cannot leave
   one behind. Only CODE leaves orgs; their other programs stay. An orgs that
   is not a list is left alone: the rules already treat it as no membership.
   Each address is read back, and any that still holds CODE fails the call,
   so Studio stops before deleting their record. */
const isEmail = e => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);
async function removeAccess(c, code, body) {
  if (!c.isAdmin) return reply(403, { error: 'Only admins can remove a leader', code: 'not-admin' });
  const idkey = String(body.idkey || '');
  if (!/^[a-z0-9_-]{1,60}$/.test(idkey)) return reply(400, { error: 'Bad record key', code: 'bad-idkey' });
  const emails = new Set(arr(body.emails).map(lower).filter(isEmail));
  const rs = await db().collection(COLL).doc('resp:' + code + ':' + idkey).get();
  if (rs.exists) {
    const own = lower(rs.get('ownerEmail')); if (isEmail(own)) emails.add(own);
    const v = parseVal(rs); if (v && isEmail(lower(v.email))) emails.add(lower(v.email));
  }
  if (!emails.size) return reply(400, { error: 'Their record has no email', code: 'no-email' });
  if (emails.size > 10) return reply(400, { error: 'Too many addresses', code: 'too-many' });
  const FV = admin.firestore.FieldValue;
  for (const em of emails) {
    const ref = db().collection('members').doc(em);
    await db().runTransaction(async tx => {
      const s = await tx.get(ref);
      const orgs = s.exists ? s.get('orgs') : null;
      if (!Array.isArray(orgs) || orgs.indexOf(code) < 0) return;
      tx.update(ref, { orgs: FV.arrayRemove(code), updatedAt: FV.serverTimestamp() });
    });
    const after = await ref.get();
    const orgs = after.exists ? after.get('orgs') : null;
    if (Array.isArray(orgs) && orgs.indexOf(code) >= 0)
      return reply(500, { error: 'Their access could not be removed. Try again.', code: 'still-member' });
  }
  console.log('members remove-access', code, idkey, emails.size, 'address(es)');
  return reply(200, { ok: true, removed: emails.size });
}

/* POST { action: 'team-round', code, token }: the program's current team
   round, set by the leader who opened it. Members may not write org:CODE, so
   it is set here, and only teamRound, only to a team round the caller owns. */
async function setTeamRound(c, code, body) {
  const token = String(body.token || '');
  if (!/^[A-Za-z0-9_-]{1,40}$/.test(token)) return reply(400, { error: 'Bad round' });
  const col = db().collection(COLL);
  const roundSnap = await col.doc('peer:' + code + ':' + token).get();
  const round = parseVal(roundSnap);
  if (!round || round.mode !== 'team') return reply(404, { error: 'No team round found' });
  if (lower(roundSnap.get('ownerEmail')) !== c.email) return reply(403, { error: 'That round is not yours' });
  const ref = col.doc('org:' + code);
  return db().runTransaction(async tx => {
    const org = parseVal(await tx.get(ref));
    if (!org) return reply(404, { error: 'No program found for ' + code });
    org.teamRound = { token, round: num(round.round) || 1, openedAt: num(round.openedAt) || Date.now() };
    tx.update(ref, { value: JSON.stringify(org) });
    return reply(200, { ok: true, teamRound: org.teamRound });
  });
}

exports.handler = withCors('GET, POST, OPTIONS', 'Content-Type, Authorization', async function (event) {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: HDR, body: '' };
  if (event.httpMethod !== 'GET' && event.httpMethod !== 'POST') return reply(405, { error: 'GET or POST only' });

  const missing = missingEnv();
  if (missing.length) return reply(500, { error: 'Server is not configured (' + missing.join(', ') + ')' });

  let body = {};
  if (event.httpMethod === 'POST') {
    try { body = JSON.parse(event.body || '{}') || {}; } catch (e) { return reply(400, { error: 'Bad JSON' }); }
  }
  const code = cleanCode(event.httpMethod === 'GET' ? (event.queryStringParameters || {}).code : body.code);
  try {
    const c = await caller(event, code);
    if (c.refuse) return c.refuse;
    const site = (String(process.env.RELEASE_EMAIL_SITE || '').trim() || (process.env.FIREBASE_PROJECT_ID === 'jj-playbook-dev'
      ? 'https://dev.playbook.jadin-jones.com' : 'https://playbook.jadin-jones.com')).replace(/\/+$/, '');
    const dmCtx = { reply, revokedIn, siteUrl: site, mailSite: site };
    if (event.httpMethod === 'GET' && (event.queryStringParameters || {}).dm === 'list') return await dm.list(c, code, dmCtx);
    if (event.httpMethod === 'GET') return await list(c, code);
    if (body.action === 'report') return await safety.report(c, code, body, dmCtx);
    if (body.action === 'dm-pref') return await dm.setPref(c, code, body, dmCtx);
    if (body.action === 'dm-report') return await dm.report(c, code, body, dmCtx);
    if (body.action === 'evidence') return await addEvidence(c, code, body);
    if (body.action === 'team-round') return await setTeamRound(c, code, body);
    if (body.action === 'remove-access') return await removeAccess(c, code, body);
    /* Links in the push and the email go to this site's own address (Dev or
       live), as Momentum's do. */
    if (body.action === 'dm-send') return await dm.send(c, code, body, dmCtx);
    if (body.action === 'dm-delete') return await dm.remove(c, code, body, dmCtx);
    if (body.action === 'dm-typing') return await dm.typing(c, code, body, dmCtx);
    if (body.action === 'dm-edit') return await dm.edit(c, code, body, dmCtx);
    if (body.action === 'dm-seen') return await dm.seen(c, code, body, dmCtx);
    if (body.action === 'avatar-sync') return await avatar.sync(c, code, body, dmCtx);
    return reply(400, { error: 'Unknown action' });
  } catch (e) {
    console.error('members', code, e);
    return reply(500, { error: 'Could not reach the program right now. Try again in a moment.' });
  }
});
