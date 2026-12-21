/* Weekly Momentum messages: what a message is, how its email reads, and how
 * it is sent (email to everyone in the program, a phone notification to
 * everyone with notifications on). Used by /api/momentum (the Studio and the
 * app) and by the scheduled sender (netlify/functions/momentum-send.js).
 *
 * A message is one record, mom:CODE:ID, that only these functions touch:
 *   { id, title, sub, body, video, thumb, at, createdAt, updatedAt, sentAt, sent }
 * body is plain text (blank lines make paragraphs), video a link to the
 * video, thumb a small JPEG data URL shown in the app and (through
 * /api/momentum?thumb=...) in the email, at when it goes out.
 */
const { admin, app, db } = require('./firebase-admin');
const { sendMail } = require('./mailer');

const COLL = 'jj_playbook';
const FROM_NAME = 'Jadin | Jones Team';
const PUSH_TITLE = 'New Weekly Message from Jadin | Jones';

const lower = e => String(e || '').trim().toLowerCase();
const esc = s => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const env = k => { const s = String(process.env[k] || '').trim(); return /^(["']).*\1$/s.test(s) ? s.slice(1, -1).trim() : s; };
function parseVal(snap) {
  if (!snap || !snap.exists) return null;
  const raw = snap.get('value');
  if (typeof raw !== 'string') return null;
  try { const v = JSON.parse(raw); return v && typeof v === 'object' ? v : null; } catch (e) { return null; }
}
async function prefix(p) {
  const FP = admin.firestore.FieldPath.documentId();
  return (await db().collection(COLL).where(FP, '>=', p).where(FP, '<', p + '').get()).docs;
}
const ref = (code, id) => db().collection(COLL).doc('mom:' + code + ':' + id);
const seenRef = (code, id, idkey) => db().collection(COLL).doc('momseen:' + code + ':' + id + ':' + idkey);
const validId = id => /^[a-z0-9]{6,24}$/.test(String(id || ''));

async function list(code) {
  return (await prefix('mom:' + code + ':')).map(parseVal).filter(m => m && m.id && m.title)
    .sort((a, b) => (b.at || 0) - (a.at || 0));
}
async function one(code, id) { return validId(id) ? parseVal(await ref(code, id).get()) : null; }
const save = (code, m) => ref(code, m.id).set({ value: JSON.stringify(m) });
const remove = (code, id) => ref(code, id).delete();

/* Everyone in the program with an email address: no revoked people, no
   preview or sample records, each address once. */
async function audience(code) {
  const [people, revoked] = await Promise.all([prefix('resp:' + code + ':'), prefix('rev:' + code + ':')]);
  const gone = new Set(revoked.map(d => d.id.split(':').slice(2).join(':')));
  const seen = new Set(), out = [];
  people.forEach(doc => {
    const p = parseVal(doc), idkey = doc.id.split(':').slice(2).join(':'), to = lower(p && p.email);
    if (!p || !idkey || idkey === '__preview__' || /^sample-/.test(idkey) || gone.has(idkey) || p.noNotify) return;   // noNotify: emergency logins get no mail
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to) || seen.has(to)) return;
    seen.add(to); out.push({ idkey, email: to, name: String(p.name || '') });
  });
  return out;
}

const siteUrl = () => (env('RELEASE_EMAIL_SITE') || (env('FIREBASE_PROJECT_ID') === 'jj-playbook-dev'
  ? 'https://dev.playbook.jadin-jones.com' : 'https://playbook.jadin-jones.com')).replace(/\/+$/, '');
const linkFor = (code, id) => siteUrl() + '/?go=' + encodeURIComponent('mom:' + code + ':' + id);
const thumbUrl = (code, m) => siteUrl() + '/api/momentum?thumb=' + encodeURIComponent(m.id) + '&code=' + encodeURIComponent(code) + '&v=' + (m.updatedAt || m.createdAt || 0);
const isVideo = m => !!String(m.video || '').trim();
/* The first lines of a written message, for the email. */
function teaser(body, max) {
  const t = String(body || '').replace(/\s+/g, ' ').trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, max); const sp = cut.lastIndexOf(' ');
  return (sp > max * 0.6 ? cut.slice(0, sp) : cut).replace(/[\s,;:.]+$/, '') + '...';
}

/* The Champion's Circle calls its Resources tab Inbox, as the app does. */
function tabName(org) {
  const t = org && org.orgType;
  const cc = t === 'cc' ? true : (t === 'org' ? false : /champion.?s?\s*circle/i.test(String((org && org.name) || '')));
  return cc ? 'Inbox' : 'Resources';
}

function render({ orgName, m, link, thumb, contact, tab }) {
  const mail = String(contact || 'charlie@jadin-jones.com');
  const NAVY = '#033266', LIME = '#D9E244', INK = '#1D2B3A', MUTE = '#6B7A8C', PAGE = '#F4F6F9';
  const FONT = 'Montserrat,Arial,Helvetica,sans-serif';
  const home = siteUrl();
  const video = isVideo(m);
  const cta = video ? "Watch this week's message" : "Read this week's message";
  const lead = video ? '' : teaser(m.body, 230);
  const subject = m.title;
  const phone = 'This button may open in your browser. If you added the Playbook to your home screen, open that icon and tap ' + (tab || 'Resources') + '.';
  const text = ["This week's Momentum message: " + m.title].concat(m.sub ? [m.sub] : []).concat(lead ? ['', lead] : [])
    .concat(['', cta + ':', link, '', 'Viewing on your phone? ' + phone.replace('This button', 'The link'), '',
      'Questions? Contact ' + mail, 'Jadin | Jones Team']).join('\n');
  const html = '<!doctype html><html lang="en"><head><meta charset="utf-8">'
    + '<meta name="viewport" content="width=device-width,initial-scale=1">'
    + '<title>' + esc(subject) + '</title>'
    + '<link href="https://fonts.googleapis.com/css2?family=Montserrat:wght@400;600;800&display=swap" rel="stylesheet">'
    + '<!--[if mso]><style>*{font-family:Arial,Helvetica,sans-serif!important}</style><![endif]-->'
    + '<style>@media (max-width:480px){.jj-pad{padding-left:24px!important;padding-right:24px!important}.jj-h1{font-size:24px!important}}</style>'
    + '</head><body style="margin:0;padding:0;background:' + PAGE + '">'
    + '<div style="display:none;max-height:0;overflow:hidden;opacity:0;mso-hide:all">' + esc(lead || (video ? 'A new video for this week.' : m.title)) + '</div>'
    + '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="' + PAGE + '" style="background:' + PAGE + '">'
    + '<tr><td align="center" style="padding:28px 12px">'
    + '<table role="presentation" width="520" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:520px">'
    + '<tr><td align="center" bgcolor="' + NAVY + '" style="background:' + NAVY + ';padding:22px 24px">'
    + '<img src="' + esc(home) + '/assets/jj-lockup.png" width="150" alt="JADIN | JONES" style="display:block;width:150px;max-width:100%;height:auto;border:0;outline:none;margin:0 auto;'
    + 'font-family:' + FONT + ';font-size:14px;font-weight:800;letter-spacing:0.22em;color:#FFFFFF;text-align:center">'
    + '</td></tr>'
    + '<tr><td align="center" class="jj-pad" bgcolor="#FFFFFF" style="background:#FFFFFF;padding:44px 40px 26px">'
    + '<div style="font-family:' + FONT + ';font-size:11px;font-weight:600;letter-spacing:0.2em;text-transform:uppercase;color:' + MUTE + '">This week\'s Momentum message</div>'
    + '<h1 class="jj-h1" style="margin:12px 0 0;font-family:' + FONT + ';font-size:28px;line-height:1.2;font-weight:800;color:' + NAVY + '">' + esc(m.title) + '</h1>'
    + (m.sub ? '<p style="margin:8px 0 0;font-family:' + FONT + ';font-size:14px;line-height:1.5;color:' + MUTE + '">' + esc(m.sub) + '</p>' : '')
    + (thumb ? '<a href="' + esc(link) + '" style="display:block;margin:22px 0 0;text-decoration:none"><img src="' + esc(thumb) + '" width="440" alt="' + esc(video ? 'Play the video' : m.title) + '" style="display:block;width:100%;max-width:440px;height:auto;border:0;outline:none;margin:0 auto"></a>' : '')
    + (lead ? '<p style="margin:20px 0 0;font-family:' + FONT + ';font-size:15px;line-height:1.6;color:' + INK + ';text-align:left">' + esc(lead) + '</p>' : '')
    + '<table role="presentation" cellpadding="0" cellspacing="0" border="0" align="center" style="margin-top:26px"><tr>'
    + '<td bgcolor="' + LIME + '" style="background:' + LIME + '">'
    + '<a href="' + esc(link) + '" style="display:inline-block;padding:15px 34px;border:1px solid ' + LIME + ';font-family:' + FONT + ';font-size:14px;font-weight:800;color:' + NAVY + ';text-decoration:none">' + esc(cta) + '</a>'
    + '</td></tr></table>'
    + '<p style="margin:26px 0 0;font-family:' + FONT + ';font-size:12px;line-height:1.5;color:' + MUTE + '">Sent each week to ' + esc(orgName) + '.</p>'
    + '</td></tr>'
    + '<tr><td align="center" style="padding:18px 24px 0">'
    + '<p style="margin:0 0 10px;font-family:' + FONT + ';font-size:12px;line-height:1.6;color:' + MUTE + '"><b style="color:' + INK + '">Viewing on your phone?</b> ' + phone + '</p>'
    + '<p style="margin:0;font-family:' + FONT + ';font-size:12px;line-height:1.7;color:' + MUTE + '">Questions? Contact <a href="mailto:' + esc(mail) + '" style="color:' + NAVY + ';text-decoration:underline">' + esc(mail) + '</a><br>Jadin | Jones Team</p>'
    + '</td></tr>'
    + '</table></td></tr></table></body></html>';
  return { subject, text, html };
}

/* The phone notification, to every device of the people given (their
   push:<idkey> records), or to everyone on the program's code. Web push only,
   as functions/index.js sends it. Returns how many devices took it. */
async function pushTo(code, idkeys, m) {
  const want = new Set(idkeys);
  const tokens = new Set();
  (await prefix('push:')).forEach(d => {
    const p = parseVal(d);
    if (!p || !p.token || /^push:TT(36|10):/.test(d.id)) return;
    if (want.has(p.idkey)) tokens.add(p.token);
  });
  const all = Array.from(tokens);
  if (!all.length) return 0;
  const link = linkFor(code, m.id);
  const body = (isVideo(m) ? '▶ Video: ' : '') + m.title;
  let sent = 0;
  for (let i = 0; i < all.length; i += 500) {
    const res = await admin.messaging(app()).sendEachForMulticast({
      tokens: all.slice(i, i + 500),
      notification: { title: PUSH_TITLE, body },
      data: { url: link, go: 'mom:' + code + ':' + m.id },
      webpush: { notification: { title: PUSH_TITLE, body, icon: '/assets/icon-192.png', badge: '/assets/icon-192.png', tag: 'jj-momentum' },
        fcmOptions: { link }, data: { url: link, go: 'mom:' + code + ':' + m.id } }
    });
    res.responses.forEach(r => { if (r.success) sent++; });
  }
  return sent;
}

/* One notification each to the people listed: [{ idkey, title, body, link, go, tag }].
   Returns how many phones took it. */
async function pushEach(list) {
  const byKey = {};
  (await prefix('push:')).forEach(d => {
    const p = parseVal(d);
    if (!p || !p.token || !p.idkey || /^push:TT(36|10):/.test(d.id)) return;
    (byKey[p.idkey] = byKey[p.idkey] || new Set()).add(p.token);
  });
  let sent = 0;
  for (const n of list) {
    const tokens = Array.from(byKey[n.idkey] || []);
    if (!tokens.length) continue;
    const res = await admin.messaging(app()).sendEachForMulticast({
      tokens, notification: { title: n.title, body: n.body }, data: { url: n.link, go: n.go },
      webpush: { notification: { title: n.title, body: n.body, icon: '/assets/icon-192.png', badge: '/assets/icon-192.png', tag: n.tag || 'jj' },
        fcmOptions: { link: n.link }, data: { url: n.link, go: n.go } }
    });
    res.responses.forEach(r => { if (r.success) sent++; });
  }
  return sent;
}

/* Email one message to the people given. done/failed are kept on the message
   as it goes, so a run cut short carries on where it stopped and nobody is
   mailed twice. Returns { sent, failed, outOfTime }. */
async function mailTo(code, org, m, people, opts) {
  const o = opts || {}, started = Date.now(), budget = o.budgetMs || 20000;
  const replyTo = env('RELEASE_EMAIL_REPLY_TO') || 'charlie@jadin-jones.com';
  const mail = render({ orgName: org.name || code, m, link: linkFor(code, m.id), thumb: m.thumb ? thumbUrl(code, m) : '', tab: tabName(org) });
  const stats = { sent: 0, failed: 0, outOfTime: false };
  m.done = m.done || {}; m.failed = m.failed || {};
  for (const p of people) {
    if (!o.test && m.done[p.idkey]) continue;
    if (Date.now() - started > budget) { stats.outOfTime = true; break; }
    try {
      await sendMail({ to: p.email, subject: (o.test ? '[Test] ' : '') + mail.subject, text: mail.text, html: mail.html, replyTo, fromName: FROM_NAME });
      stats.sent++;
      if (!o.test) { m.done[p.idkey] = p.email; delete m.failed[p.idkey]; }
    } catch (e) {
      stats.failed++;
      if (!o.test) m.failed[p.idkey] = p.email + ': ' + String((e && (e.response || e.message)) || 'Send failed').replace(/[\r\n]+/g, ' ').slice(0, 160);
      console.error('momentum send failed', code, e && e.message);
    }
    if (!o.test && (stats.sent + stats.failed) % 5 === 0) await save(code, m).catch(() => {});
  }
  return stats;
}

module.exports = { COLL, PUSH_TITLE, parseVal, prefix, list, one, save, remove, validId, audience, render, teaser,
  isVideo, linkFor, thumbUrl, siteUrl, pushTo, pushEach, mailTo, env, seenRef };
