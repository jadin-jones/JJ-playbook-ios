/* Weekly Momentum messages for one program: what members read, and what the
 * Studio uses to write, schedule and manage them.
 *
 * On for a program only when an admin turns it on (org:CODE.momentumEnabled).
 *
 * GET  /api/momentum?code=CODE            Bearer token of a member of CODE
 *   -> { ok, messages: [...] }  the messages already out, newest first.
 *      Admins also get the scheduled ones and who each was sent to.
 * GET  /api/momentum?thumb=ID&code=CODE   no sign-in: the thumbnail picture,
 *      for the email (mail programs cannot show a picture kept in the app).
 * POST /api/momentum { action, code, ... }   admins only
 *   'save'      { id?, title, sub?, body?, video?, thumb?, at }  new or changed
 *   'delete'    { id }
 *   'test'      { id }   email it, marked [Test], to the admin asking, and
 *                        send their own phone the notification
 *   'send-now'  { id }   send it to everyone straight away
 * POST /api/momentum { action: 'seen', code, id }   any member of CODE
 *   Records that the caller opened the message (first time, last time, how
 *   many times) in momseen:CODE:ID:IDKEY. Admins opening a message are not
 *   counted. The Studio's GET (admins) lists, for every message, who opened
 *   it and who has not.
 *
 * Messages are records only these functions touch (mom:CODE:ID). The
 * scheduled sender is netlify/functions/momentum-send.js.
 */
const { auth, db, missingEnv, tokenFailure } = require('../lib/firebase-admin');
const { isMicrosoft, isConfirmed } = require('../lib/ms-verify');
const { withCors } = require('../lib/http');
const { ADMINS } = require('../lib/admins');
const { missingMailEnv } = require('../lib/mailer');
const M = require('../lib/momentum');

const HDR = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
const reply = (statusCode, body) => ({ statusCode, headers: HDR, body: JSON.stringify(body) });
const cleanCode = s => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12);
const slug = s => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
const lower = e => String(e || '').trim().toLowerCase();
const line = (t, max) => String(t == null ? '' : t).replace(/\s+/g, ' ').trim().slice(0, max);
const THUMB_MAX = 400000;   // characters of data URL, about 300 KB of picture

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
  const col = db().collection(M.COLL);
  const [orgSnap, memberSnap, ownSnap, ownRev] = await Promise.all([
    col.doc('org:' + code).get(), db().collection('members').doc(email).get(),
    col.doc('resp:' + code + ':' + idkey).get(), col.doc('rev:' + code + ':' + idkey).get()]);
  const org = M.parseVal(orgSnap);
  if (!org) return { refuse: reply(404, { error: 'No program found for ' + code, code: 'no-program' }) };
  if (!isAdmin) {
    const orgs = memberSnap.exists ? memberSnap.get('orgs') : null;
    if (!Array.isArray(orgs) || orgs.indexOf(code) < 0 || !M.parseVal(ownSnap))
      return { refuse: reply(403, { error: 'You are not in this program', code: 'not-member' }) };
    if (M.parseVal(ownRev)) return { refuse: reply(403, { error: 'Your access to this program has ended', code: 'revoked' }) };
    if (!org.momentumEnabled) return { refuse: reply(404, { error: 'This program has no Momentum messages', code: 'off' }) };
  }
  return { email, idkey, isAdmin, org };
}

/* What the app shows of a message; admins also see where it stands. */
function shape(m, now, isAdmin) {
  const o = { id: m.id, title: m.title, sub: m.sub || '', body: m.body || '', video: m.video || '', thumb: m.thumb || '', at: m.at };
  if (isAdmin) {
    const done = Object.keys(m.done || {}).length, failed = Object.keys(m.failed || {});
    o.status = m.sentAt ? 'sent' : (m.sending ? 'sending' : (m.at <= now ? 'due' : 'scheduled'));
    o.sentAt = m.sentAt || 0; o.sentTo = done; o.pushed = m.pushed || 0;
    o.failed = failed.map(k => m.failed[k]); o.missed = !!m.missed;
  }
  return o;
}
/* Who opened each message: { msgId: [{ idkey, name, at, first, count }] },
   from the momseen records. Names come from the person's own record. */
async function seenMap(code) {
  const by = {};
  (await M.prefix('momseen:' + code + ':')).forEach(d => {
    const v = M.parseVal(d), parts = d.id.split(':');
    if (!v || parts.length !== 4) return;
    (by[parts[2]] = by[parts[2]] || []).push({ idkey: parts[3], name: v.name || '', at: v.at || 0, first: v.first || v.at || 0, count: v.count || 1 });
  });
  return by;
}
async function board(c, code, now) {
  const all = await M.list(code);
  const out = all.filter(m => c.isAdmin || m.at <= now).map(m => shape(m, now, c.isAdmin));
  if (c.isAdmin) {
    const [by, people] = await Promise.all([seenMap(code), M.audience(code)]);
    const roster = {}; people.forEach(p => { roster[p.idkey] = p.name || p.email; });
    out.forEach(o => {
      const seen = (by[o.id] || []).filter(x => roster[x.idkey] !== undefined)
        .map(x => ({ name: roster[x.idkey], at: x.at, first: x.first, count: x.count })).sort((a, b) => b.at - a.at);
      const got = new Set((by[o.id] || []).map(x => x.idkey));
      o.audience = people.length; o.seen = seen;
      o.notSeen = people.filter(p => !got.has(p.idkey)).map(p => p.name || p.email).sort((a, b) => a.localeCompare(b));
    });
  }
  return reply(200, { ok: true, code, now, on: !!c.org.momentumEnabled, isAdmin: c.isAdmin, messages: out });
}

async function thumb(q) {
  const code = cleanCode(q.code), m = await M.one(code, q.thumb);
  const d = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec((m && m.thumb) || '');
  if (!d) return { statusCode: 404, headers: { 'Content-Type': 'text/plain' }, body: 'Not found' };
  return { statusCode: 200, isBase64Encoded: true, body: d[2],
    headers: { 'Content-Type': d[1], 'Cache-Control': 'public, max-age=31536000, immutable' } };
}

async function post(c, code, body, now) {
  const action = String(body.action || '');
  if (action === 'seen') {
    if (c.isAdmin) return reply(200, { ok: true, code, counted: false });   // the Studio's own previews do not count
    const m = await M.one(code, body.id);
    if (!m || !m.sentAt || m.at > now) return reply(404, { error: 'That message is not out' });
    const ref = M.seenRef(code, m.id, c.idkey), prev = M.parseVal(await ref.get()) || {};
    const own = M.parseVal(await db().collection(M.COLL).doc('resp:' + code + ':' + c.idkey).get()) || {};
    await ref.set({ value: JSON.stringify({ first: prev.first || now, at: now, count: (prev.count || 0) + 1,
      name: line(own.name || prev.name || '', 80), email: c.email }) });
    return reply(200, { ok: true, code, counted: true });
  }
  if (!c.isAdmin) return reply(403, { error: 'Admins only' });
  if (action === 'save') {
    const title = line(body.title, 120);
    if (!title) return reply(400, { error: 'Give the message a title' });
    const text = String(body.body == null ? '' : body.body).replace(/\r\n?/g, '\n').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim().slice(0, 20000);
    const video = line(body.video, 600);
    if (video && !/^https:\/\/[^\s]+$/i.test(video)) return reply(400, { error: 'The video link must start with https://' });
    if (!text && !video) return reply(400, { error: 'Add the message, a video link, or both' });
    const at = Number(body.at);
    if (!isFinite(at) || at < now - 400 * 86400000 || at > now + 400 * 86400000) return reply(400, { error: 'Choose when it goes out' });
    const old = body.id ? await M.one(code, body.id) : null;
    if (body.id && !old) return reply(404, { error: 'That message is no longer there' });
    let th = old ? (old.thumb || '') : '';
    if (typeof body.thumb === 'string') {
      if (body.thumb === '') th = '';
      else if (!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(body.thumb) || body.thumb.length > THUMB_MAX)
        return reply(400, { error: 'That picture is too large. Try a smaller one.' });
      else th = body.thumb;
    }
    const m = Object.assign({}, old || { id: now.toString(36) + Math.random().toString(36).slice(2, 8), createdAt: now, by: c.email },
      { title, sub: line(body.sub, 120), body: text, video, thumb: th, updatedAt: now });
    /* The time can move until it has gone out; a message already sent keeps
       the time it was sent at. Moving one that is due into the future, or
       saving a new one in the past, never sends it by surprise: a new message
       dated in the past is filed as already out, without an email. */
    if (!m.sentAt) { m.at = at; if (!old && at <= now) { m.sentAt = now; m.quiet = true; } }
    await M.save(code, m);
    return null;
  }
  const m = await M.one(code, body.id);
  if (!m) return reply(404, { error: 'That message is no longer there' });
  if (action === 'delete') { await M.remove(code, m.id); return null; }
  if (action === 'test' || action === 'send-now') {
    const missing = missingMailEnv();
    if (missing.length) return reply(500, { error: 'Email is not set up on this site (' + missing.join(', ') + ')' });
  }
  if (action === 'test') {
    const s = await M.mailTo(code, c.org, m, [{ idkey: c.idkey, email: c.email }], { test: true });
    let pushed = 0; try { pushed = await M.pushTo(code, [c.idkey], m); } catch (e) { console.error('momentum test push failed', e && e.message); }
    if (!s.sent) return reply(502, { error: 'The test email could not be sent' });
    return { extra: { test: { to: c.email, pushed } } };
  }
  if (action === 'send-now') {
    if (m.sentAt && !m.quiet) return reply(409, { error: 'This message has already been sent' });
    if (!c.org.momentumEnabled) return reply(400, { error: 'Turn Momentum messages on for this organization first' });
    m.at = Math.min(m.at || now, now); delete m.quiet; delete m.sentAt; m.sending = now;
    await M.save(code, m);
    const people = await M.audience(code);
    const s = await M.mailTo(code, c.org, m, people, { budgetMs: 18000 });
    if (!s.outOfTime) {
      try { m.pushed = await M.pushTo(code, people.map(p => p.idkey), m); } catch (e) { console.error('momentum push failed', e && e.message); }
      m.sentAt = Date.now(); delete m.sending;
    }
    await M.save(code, m);
    return { extra: { sent: { emails: s.sent, failed: s.failed, more: s.outOfTime } } };
  }
  return reply(400, { error: 'Unknown action' });
}

const inner = withCors('GET, POST, OPTIONS', 'Content-Type, Authorization', async function (event) {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: HDR, body: '' };
  const missing = missingEnv();
  if (missing.length) return reply(500, { error: 'Server is not configured (' + missing.join(', ') + ')' });
  const now = Date.now();
  try {
    if (event.httpMethod === 'GET') {
      const q = event.queryStringParameters || {};
      const code = cleanCode(q.code);
      const c = await caller(event, code); if (c.refuse) return c.refuse;
      return await board(c, code, now);
    }
    if (event.httpMethod === 'POST') {
      let body = {};
      try { body = JSON.parse(event.body || '{}') || {}; } catch (e) { return reply(400, { error: 'Bad request' }); }
      const code = cleanCode(body.code);
      const c = await caller(event, code); if (c.refuse) return c.refuse;
      const r = await post(c, code, body, now);
      if (r && r.statusCode) return r;
      const b = await board(c, code, Date.now());
      if (r && r.extra) { const j = JSON.parse(b.body); Object.assign(j, r.extra); b.body = JSON.stringify(j); }
      return b;
    }
    return reply(405, { error: 'GET or POST only' });
  } catch (e) {
    console.error('momentum failed', e && e.message);
    return reply(502, { error: 'Momentum messages could not be reached. Try again.' });
  }
});

/* The thumbnail is a picture, not JSON, and is asked for by mail programs:
   it is answered here, before the JSON wrapper sets its own headers. */
exports.handler = async function (event, context) {
  const q = (event && event.queryStringParameters) || {};
  if (event && event.httpMethod === 'GET' && q.thumb) {
    try { if (!missingEnv().length) return await thumb(q); } catch (e) { console.error('momentum thumb failed', e && e.message); }
    return { statusCode: 404, headers: { 'Content-Type': 'text/plain' }, body: 'Not found' };
  }
  return inner(event, context);
};
