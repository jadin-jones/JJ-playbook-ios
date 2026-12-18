/* One email a day to a group's members when its chat had new messages: who
 * posted and how many, with a button back into the chat. No messages, no
 * email.
 *
 * Scheduled (netlify.toml: every 10 minutes through the UTC hours that can
 * hold 2:30pm Central). It mails only in the hour from 2:30pm Central.
 *
 * It covers the 24 hours up to 2:30pm Central, so a message sent later in
 * the day is in tomorrow's email and none is missed.
 *
 * Who gets it: every member of the group with a usable email address, except
 *  - someone whose access was removed (rev:CODE:IDKEY),
 *  - someone who wrote every one of those messages themselves.
 * The email never carries the text of a message, only names and a count.
 *
 * Groups: those whose chat is on, by the same test as the app's chatOn():
 * chatEnabled, a Champion's Circle, or the Community. Twin Thieves programs
 * and SAMPLE organizations are skipped.
 *
 * Each person gets at most one a day: chatdig:CODE holds the day and the
 * people already mailed, and is rewritten after every send, so a run that
 * runs out of time is finished by the next one without repeats. It is one
 * record per group, replaced daily.
 *
 * Runs on the live project only, unless CHAT_DIGEST_ON=1 (so the Dev site
 * stays quiet). CHAT_DIGEST_OFF=1 switches it off.
 *
 * Env: FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL, FIREBASE_PRIVATE_KEY,
 * SMTP_USER, SMTP_PASS. Optional: RELEASE_EMAIL_REPLY_TO (default
 * charlie@jadin-jones.com), RELEASE_EMAIL_SITE.
 */
const { admin, db, missingEnv } = require('../lib/firebase-admin');
const { sendMail, missingMailEnv } = require('../lib/mailer');
const { centralAt } = require('./release-email')._test;

const COLL = 'jj_playbook';
const LIVE_PROJECT = 'test-6b2ab';
const DAY = 86400000;
const WINDOW = 60 * 60 * 1000;           // mail only in the hour from 2:30pm Central
const BUDGET_MS = 20000;                 // stop before Netlify's 30s limit
const TZ = 'America/Chicago';
const SEND_HOUR = 14, SEND_MIN = 30;
const FROM_NAME = 'Jadin | Jones Team';
const TT_PROGRAMS = ['TT36', 'TT10'];

const env = k => String(process.env[k] || '').trim();
const lower = e => String(e || '').trim().toLowerCase();
const esc = s => String(s == null ? '' : s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function parseVal(snap) {
  if (!snap || !snap.exists) return null;
  const raw = snap.get('value');
  if (typeof raw !== 'string') return null;
  try { const v = JSON.parse(raw); return v && typeof v === 'object' ? v : null; } catch (e) { return null; }
}

/* Today's date in Central, YYYY-MM-DD, at instant t. */
const centralDate = t => new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(t));

/* The day's send, when `now` is inside its hour: { date, from, to }, else null. */
function period(now) {
  const date = centralDate(now);
  const at = d => { const t = centralAt(d, SEND_HOUR); return t == null ? null : t + SEND_MIN * 60000; };
  const to = at(date);
  if (to == null || now < to || now - to >= WINDOW) return null;
  const from = at(centralDate(to - DAY + 3600000));   // 2:30pm the day before, DST-safe
  return { date, from, to };
}

/* The app's chatOn(), for an organization record. */
function chatOn(o) {
  if (!o) return false;
  const name = String(o.name || '');
  const cc = o.orgType === 'cc' ? true : (o.orgType === 'org' ? false : /champion.?s?\s*circle/i.test(name));
  return !!(o.chatEnabled || cc || /champion(ship)?\s*playbook\s*comm/i.test(name));
}

/* What one member should be told about the day's messages, or null for no email. */
function forMember(msgs, idkey) {
  const theirs = msgs.filter(m => m && m.authorIdkey !== idkey);
  if (!theirs.length) return null;
  const names = [];
  theirs.forEach(m => { const n = String(m.authorName || '').trim(); if (n && names.indexOf(n) < 0) names.push(n); });
  const mentioned = [];
  theirs.forEach(m => { if (Array.isArray(m.mentions) && m.mentions.indexOf(idkey) >= 0) {
    const n = String(m.authorName || '').trim() || 'Someone'; if (mentioned.indexOf(n) < 0) mentioned.push(n); } });
  return { count: theirs.length, names, mentioned };
}

/* "Ann Lee", "Ann Lee and Bob Ray", "Ann Lee, Bob Ray and 2 others". */
function nameList(names) {
  if (!names.length) return 'Your group';
  if (names.length === 1) return names[0];
  if (names.length === 2) return names[0] + ' and ' + names[1];
  const rest = names.length - 2;
  return names[0] + ', ' + names[1] + ' and ' + rest + (rest === 1 ? ' other' : ' others');
}

function render({ orgName, count, names, mentioned, link, site, contact }) {
  const mail = String(contact || 'charlie@jadin-jones.com');
  const NAVY = '#033266', LIME = '#D9E244', INK = '#1D2B3A', MUTE = '#6B7A8C', PAGE = '#F4F6F9';
  const FONT = 'Montserrat,Arial,Helvetica,sans-serif';
  const home = String(site || 'https://playbook.jadin-jones.com').replace(/\/+$/, '');
  const n = count + (count === 1 ? ' new message' : ' new messages');
  const subject = n + ' in the ' + orgName + ' chat';
  const who = nameList(names) + ' posted in the last day.';
  const at = (mentioned && mentioned.length) ? nameList(mentioned) + ' mentioned you.' : '';
  const text = [n + ' in the ' + orgName + ' chat.', '', who].concat(at ? [at] : [])
    .concat(['', 'Open the chat:', link, '', 'Viewing on your phone? The link may open in your browser. If you added the Playbook to your home screen, open that icon and tap Chat.', '', 'Questions? Contact ' + mail, 'Jadin | Jones Team']).join('\n');
  const html = '<!doctype html><html lang="en"><head><meta charset="utf-8">'
    + '<meta name="viewport" content="width=device-width,initial-scale=1">'
    + '<title>' + esc(subject) + '</title>'
    + '<link href="https://fonts.googleapis.com/css2?family=Montserrat:wght@400;600;800&display=swap" rel="stylesheet">'
    + '<!--[if mso]><style>*{font-family:Arial,Helvetica,sans-serif!important}</style><![endif]-->'
    + '<style>@media (max-width:480px){.jj-pad{padding-left:24px!important;padding-right:24px!important}.jj-h1{font-size:24px!important}}</style>'
    + '</head><body style="margin:0;padding:0;background:' + PAGE + '">'
    + '<div style="display:none;max-height:0;overflow:hidden;opacity:0;mso-hide:all">' + esc(who) + '</div>'
    + '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="' + PAGE + '" style="background:' + PAGE + '">'
    + '<tr><td align="center" style="padding:28px 12px">'
    + '<table role="presentation" width="520" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:520px">'
    + '<tr><td align="center" bgcolor="' + NAVY + '" style="background:' + NAVY + ';padding:22px 24px">'
    + '<img src="' + esc(home) + '/assets/jj-lockup.png" width="150" alt="JADIN | JONES" style="display:block;width:150px;max-width:100%;height:auto;border:0;outline:none;margin:0 auto;'
    + 'font-family:' + FONT + ';font-size:14px;font-weight:800;letter-spacing:0.22em;color:#FFFFFF;text-align:center">'
    + '</td></tr>'
    + '<tr><td align="center" class="jj-pad" bgcolor="#FFFFFF" style="background:#FFFFFF;padding:44px 40px 26px">'
    + '<div style="font-family:' + FONT + ';font-size:11px;font-weight:600;letter-spacing:0.2em;text-transform:uppercase;color:' + MUTE + '">' + esc(orgName) + ' chat</div>'
    + '<h1 class="jj-h1" style="margin:12px 0 0;font-family:' + FONT + ';font-size:30px;line-height:1.2;font-weight:800;color:' + NAVY + '">' + esc(n) + '</h1>'
    + '<p style="margin:12px 0 ' + (at ? '6' : '30') + 'px;font-family:' + FONT + ';font-size:15px;line-height:1.5;color:' + INK + '">' + esc(who) + '</p>'
    + (at ? '<p style="margin:0 0 30px;font-family:' + FONT + ';font-size:15px;line-height:1.5;font-weight:800;color:' + NAVY + '">' + esc(at) + '</p>' : '')
    + '<table role="presentation" cellpadding="0" cellspacing="0" border="0" align="center"><tr>'
    + '<td bgcolor="' + LIME + '" style="background:' + LIME + '">'
    + '<a href="' + esc(link) + '" style="display:inline-block;padding:15px 34px;border:1px solid ' + LIME + ';font-family:' + FONT + ';font-size:14px;font-weight:800;color:' + NAVY + ';text-decoration:none">Open the chat</a>'
    + '</td></tr></table>'
    + '<p style="margin:26px 0 0;font-family:' + FONT + ';font-size:12px;line-height:1.5;color:' + MUTE + '">Sent on days your group\'s chat has new messages.</p>'
    + '</td></tr>'
    + '<tr><td align="center" style="padding:18px 24px 0">'
    + '<p style="margin:0 0 10px;font-family:' + FONT + ';font-size:12px;line-height:1.6;color:' + MUTE + '"><b style="color:' + INK + '">Viewing on your phone?</b> This button may open in your browser. If you added the Playbook to your home screen, open that icon and tap Chat.</p>'
    + '<p style="margin:0;font-family:' + FONT + ';font-size:12px;line-height:1.7;color:' + MUTE + '">Questions? Contact <a href="mailto:' + esc(mail) + '" style="color:' + NAVY + ';text-decoration:underline">' + esc(mail) + '</a><br>Jadin | Jones Team</p>'
    + '</td></tr>'
    + '</table></td></tr></table></body></html>';
  return { subject, text, html };
}

/* ---------- Firestore ---------- */

async function prefix(p) {
  const FP = admin.firestore.FieldPath.documentId();
  const snap = await db().collection(COLL).where(FP, '>=', p).where(FP, '<', p + '').get();
  return snap.docs;
}

async function run(now) {
  const started = Date.now();
  const stats = { groups: 0, sent: 0, failed: 0, already: 0, quiet: 0, outOfTime: false };
  const per = period(now);
  if (!per) return Object.assign(stats, { idle: true });
  const site = (env('RELEASE_EMAIL_SITE') || 'https://playbook.jadin-jones.com').replace(/\/+$/, '');
  const replyTo = env('RELEASE_EMAIL_REPLY_TO') || 'charlie@jadin-jones.com';

  const orgs = (await prefix('org:')).map(parseVal).filter(o => o && o.code);
  for (const org of orgs) {
    const code = String(org.code);
    if (TT_PROGRAMS.indexOf(code) >= 0 || /^SAMPLE/i.test(code) || !chatOn(org)) continue;
    if (Date.now() - started > BUDGET_MS) { stats.outOfTime = true; break; }
    const chat = await db().collection(COLL).doc('chat:' + code).get();
    const all = (chat.exists && (chat.data() || {}).messages) || [];
    const msgs = (Array.isArray(all) ? all : []).filter(m => m && m.createdAt > per.from && m.createdAt <= per.to);
    if (!msgs.length) { stats.quiet++; continue; }
    stats.groups++;

    const markRef = db().collection(COLL).doc('chatdig:' + code);
    const old = parseVal(await markRef.get());
    const mark = (old && old.date === per.date) ? old : { date: per.date, messages: msgs.length, done: {}, failed: {} };
    const save = () => markRef.set({ value: JSON.stringify(mark) });

    const [people, revoked] = await Promise.all([prefix('resp:' + code + ':'), prefix('rev:' + code + ':')]);
    const gone = new Set(revoked.map(d => d.id.split(':').slice(2).join(':')));
    const seen = new Set();
    for (const doc of people) {
      if (Date.now() - started > BUDGET_MS) { stats.outOfTime = true; break; }
      const p = parseVal(doc);
      const idkey = doc.id.split(':').slice(2).join(':');
      const to = lower(p && p.email);
      if (!p || !idkey || idkey === '__preview__' || /^sample-/.test(idkey) || gone.has(idkey) || p.noNotify) continue;   // noNotify: emergency logins get no mail
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to) || seen.has(to)) continue;
      seen.add(to);
      if (mark.done[idkey]) { stats.already++; continue; }
      const tell = forMember(msgs, idkey);
      if (!tell) continue;
      const mail = render(Object.assign({ orgName: org.name || code, site,
        link: site + '/?go=' + encodeURIComponent('chat:' + code) }, tell));
      try {
        await sendMail({ to, subject: mail.subject, text: mail.text, html: mail.html, replyTo, fromName: FROM_NAME });
        stats.sent++; mark.done[idkey] = to; delete mark.failed[idkey];
      } catch (e) {
        stats.failed++;
        mark.failed[idkey] = String((e && (e.response || e.message)) || 'Send failed').replace(/[\r\n]+/g, ' ').slice(0, 200);
        console.error('chat-digest send failed', code, e.message);
      }
      await save().catch(e => console.error('chat-digest mark failed', code, e.message));
    }
    if (stats.outOfTime) break;
  }
  return stats;
}

exports.handler = async function () {
  if (env('CHAT_DIGEST_OFF') === '1') return { statusCode: 200, body: 'off' };
  if (env('FIREBASE_PROJECT_ID').replace(/["']/g, '') !== LIVE_PROJECT && env('CHAT_DIGEST_ON') !== '1')
    return { statusCode: 200, body: 'not the live project' };
  const missing = missingEnv().concat(missingMailEnv());
  if (missing.length) { console.error('chat-digest: missing env ' + missing.join(', ')); return { statusCode: 500, body: 'not configured' }; }
  try {
    const stats = await run(Date.now());
    if (!stats.idle) console.log('chat-digest', JSON.stringify(stats));
    return { statusCode: 200, body: JSON.stringify(stats) };
  } catch (e) {
    console.error('chat-digest failed', e && e.message);
    return { statusCode: 500, body: 'failed' };
  }
};

// For the tests in test/chat-digest.
exports._test = { period, chatOn, forMember, nameList, render, WINDOW };
