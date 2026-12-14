/* Emails every member of a program when one of its fundamentals is released.
 *
 * Scheduled (netlify.toml: every 10 minutes). Nothing calls it over HTTP.
 *
 * A fundamental's release time is worked out the way the app does it
 * (fundReleaseAt / fundUnlockDate in public/index.html):
 *   1. the organization's own date, org:CODE.releaseDates[fundId]  (7:00am)
 *   2. the master program's date, module.releaseDate               (7:00am)
 *   3. otherwise the program start + order x 30 days
 * Dates are taken as 7:00am Central. A release with no exact date is mailed
 * at the first 7:00am Central on or after it, so nobody is mailed at midnight.
 *
 * A 12-hour hold guards against a slip in Studio. relseen:CODE remembers each
 * fundamental's release time and when this function first saw it; a time that
 * is new or has changed (a date typed or edited, a start date moved, a manual
 * unlock switched back off) is not mailed until it has stood for HOLD. Set a
 * date by mistake and there are 12 hours to put it right before anyone hears.
 *
 * Each person is mailed once per fundamental: relmail:CODE:FUND:IDKEY is
 * written before the send and removed again if the send fails. A release is
 * only mailed inside WINDOW after it happens, so switching this on never
 * mails out a backlog, and a run that hits its time budget is finished by
 * the next one.
 *
 * Left out on purpose: Twin Thieves programs (they send nothing), sample
 * programs, fundamentals an admin force-unlocked by hand, the always-on
 * tools (deepwork, routine, stoplight, bamboo), __preview__ records, revoked
 * people and records with no email. The month-zero fundamental of a program
 * with no exact date is not mailed either: it opens the moment the program
 * starts, before anyone has joined.
 *
 * Runs only against the live Firebase project unless RELEASE_EMAIL_ON=1 is
 * set (so the Dev site stays quiet). RELEASE_EMAIL_OFF=1 switches it off.
 *
 * Env: FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL, FIREBASE_PRIVATE_KEY
 * (netlify/lib/firebase-admin.js); SMTP_USER, SMTP_PASS (netlify/lib/mailer.js).
 * Optional: RELEASE_EMAIL_REPLY_TO (default charlie@jadin-jones.com),
 * RELEASE_EMAIL_SITE (default https://playbook.jadin-jones.com).
 */
const { admin, db, missingEnv } = require('../lib/firebase-admin');
const { sendMail, missingMailEnv } = require('../lib/mailer');

const COLL = 'jj_playbook';
const LIVE_PROJECT = 'test-6b2ab';
const DAY = 86400000, MONTH = 30 * DAY;
const WINDOW = 36 * 60 * 60 * 1000;      // how long after a release it may still be mailed
const HOLD = 12 * 60 * 60 * 1000;        // a new or changed release time must stand this long
const BUDGET_MS = 20000;                 // stop sending before Netlify's 30s limit
const TZ = 'America/Chicago';
const RELEASE_HOUR = 7;
const FROM_NAME = 'Jadin | Jones Team';
const TT_PROGRAMS = ['TT36', 'TT10'];
const ALWAYS_ON = ['deepwork', 'routine', 'stoplight', 'bamboo'];
const RETIRED_FUNDS = ['onboarding'];
const EDITIONS = ['y1', 'y2', 'ev'];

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

/* ---------- time ---------- */

/* Minutes that `tz` is ahead of UTC at instant t (negative for Central). */
function tzOffsetMin(t, tz) {
  const p = {};
  new Intl.DateTimeFormat('en-CA', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false
  }).formatToParts(new Date(t)).forEach(x => { p[x.type] = x.value; });
  const asUTC = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second);
  return Math.round((asUTC - t) / 60000);
}

/* The instant of hour:00 Central on a YYYY-MM-DD date, or null. */
function centralAt(dateStr, hour) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(dateStr || ''));
  if (!m) return null;
  const wall = Date.UTC(+m[1], +m[2] - 1, +m[3], hour);
  let t = wall - tzOffsetMin(wall, TZ) * 60000;
  t = wall - tzOffsetMin(t, TZ) * 60000;          // settle across a DST change
  return isNaN(t) ? null : t;
}

/* The first hour:00 Central at or after instant t. */
function nextCentralHour(t, hour) {
  const local = new Date(t + tzOffsetMin(t, TZ) * 60000);
  const ymd = d => d.toISOString().slice(0, 10);
  let at = centralAt(ymd(local), hour);
  if (at < t) at = centralAt(ymd(new Date(local.getTime() + DAY)), hour);
  return at;
}

/* ---------- the app's program rules, mirrored ---------- */

const progKey = id => (id && id !== 'y1') ? ('program:master:' + id) : 'program:master';
const ovKey = (id, code) => (id && id !== 'y1') ? ('program:override:' + id + ':' + code) : ('program:override:' + code);
const orgEdition = o => (EDITIONS.indexOf(o && o.edition) >= 0 ? o.edition : 'y1');
function orgStart(o) {
  const ed = orgEdition(o);
  return Number(ed === 'y1' ? o.startDate : (o['startDate' + ed.toUpperCase()] || o.startDate)) || 0;
}

/* The organization's modules: master, with its order overrides, retired ones dropped. */
function modulesFor(master, ov) {
  const mods = (master && Array.isArray(master.modules) ? master.modules : []).map(m => {
    const o = ov && m && ov[m.id];
    return (o && o.order !== undefined) ? Object.assign({}, m, { order: o.order }) : m;
  });
  return mods.filter(m => {
    if (!m || !m.id) return false;
    const id = String(m.id).toLowerCase(), nm = String(m.name || '').trim().toLowerCase();
    return RETIRED_FUNDS.indexOf(id) < 0 && RETIRED_FUNDS.indexOf(nm) < 0;
  });
}

/* When this fundamental's release email is due for this organization, or null
   when it never is. */
function mailAt(org, m) {
  if (!org || !m || ALWAYS_ON.indexOf(m.id) >= 0) return null;
  if (org.forceUnlocked && org.forceUnlocked[m.id]) return null;
  const own = org.releaseDates && org.releaseDates[m.id];
  if (own) { const t = centralAt(own, RELEASE_HOUR); if (t != null) return t; }
  if (m.releaseDate) { const t = centralAt(m.releaseDate, RELEASE_HOUR); if (t != null) return t; }
  const st = orgStart(org), order = Number(m.order) || 0;
  if (!st || order <= 0) return null;
  return nextCentralHour(st + order * MONTH, RELEASE_HOUR);
}

/* Works out what is due at `now`.
   seenByCode[CODE] is that organization's relseen record: { fundId: { at, seen } }.
   Returns { due: [{ org, m, at }], seen: { CODE: record }, changed: [CODE] }:
   `seen` is every record as it should now be stored, `changed` the ones that
   differ from what was passed in. */
function plan(orgs, programs, seenByCode, now) {
  const due = [], seen = {}, changed = [];
  orgs.forEach(org => {
    const code = String(org.code || '');
    if (!code || TT_PROGRAMS.indexOf(code) >= 0 || /^SAMPLE/i.test(code)) return;
    const ed = orgEdition(org);
    const master = programs.master[ed] || (ed === 'y2' ? programs.master.y1 : null);
    if (!master) return;
    const before = (seenByCode && seenByCode[code]) || {};
    const after = {};
    modulesFor(master, programs.override[ed + ':' + code]).forEach(m => {
      const at = mailAt(org, m);
      if (at == null) return;
      const was = before[m.id];
      const first = (was && was.at === at && Number(was.seen)) ? Number(was.seen) : now;
      after[m.id] = { at, seen: first };
      if (now >= at && now >= first + HOLD && now - at < WINDOW) due.push({ org, m, at });
    });
    seen[code] = after;
    if (JSON.stringify(before) !== JSON.stringify(after)) changed.push(code);
  });
  return { due, seen, changed };
}

/* ---------- the email ---------- */

/* The jadin-jones.com look the invitation emails use (netlify/lib/invite-email.js):
   navy header and footer (#033266), lime accents (#D9E244), Montserrat with an
   Arial fallback, a 600px card. Email-safe: tables, inline styles, a bgcolor on
   every coloured cell, and the site's own /assets/jj-lockup.png for the logo,
   with alt text styled to read JADIN | JONES if images are blocked. */
function render({ orgName, fundName, link, site }) {
  const NAVY = '#033266', LIME = '#D9E244', BLUE = '#1A9FDA', INK = '#1D2B3A', PAGE = '#EEF2F7';
  const FONT = 'Montserrat,Arial,Helvetica,sans-serif';
  const home = String(site || 'https://playbook.jadin-jones.com').replace(/\/+$/, '');
  const bar = c => '<span style="font-weight:300;color:' + c + ';padding:0 0.2em">|</span>';
  const subject = fundName + ' is now open in ' + orgName;
  const text = [
    fundName + ' is now open.',
    '',
    'A new fundamental has been released in ' + orgName + '. It is ready for you in the Playbook:',
    '',
    link,
    '',
    'Jadin | Jones Team',
    home.replace(/^https?:\/\//, '')
  ].join('\n');
  const html = '<!doctype html><html lang="en"><head><meta charset="utf-8">'
    + '<meta name="viewport" content="width=device-width,initial-scale=1">'
    + '<title>' + esc(subject) + '</title>'
    + '<link href="https://fonts.googleapis.com/css2?family=Montserrat:wght@300;400;700;800&display=swap" rel="stylesheet">'
    + '<!--[if mso]><style>*{font-family:Arial,Helvetica,sans-serif!important}</style><![endif]-->'
    + '<style>@media (max-width:480px){.jj-pad{padding-left:22px!important;padding-right:22px!important}.jj-h1{font-size:22px!important}}</style>'
    + '</head><body style="margin:0;padding:0;background:' + PAGE + '">'
    + '<div style="display:none;max-height:0;overflow:hidden;opacity:0;mso-hide:all">' + esc(fundName) + ' is now open in ' + esc(orgName) + '.</div>'
    + '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="' + PAGE + '" style="background:' + PAGE + '">'
    + '<tr><td align="center" style="padding:24px 12px">'
    + '<table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:600px">'
    // Header: logo, program name in lime.
    + '<tr><td align="center" bgcolor="' + NAVY + '" style="background:' + NAVY + ';padding:30px 24px 6px">'
    + '<img src="' + esc(home) + '/assets/jj-lockup.png" width="220" alt="JADIN | JONES" style="display:block;width:220px;max-width:100%;height:auto;border:0;outline:none;margin:0 auto;'
    + 'font-family:' + FONT + ';font-size:16px;font-weight:800;letter-spacing:0.22em;color:#FFFFFF;text-align:center">'
    + '<div style="font-family:' + FONT + ';font-size:11px;font-weight:700;letter-spacing:0.24em;text-transform:uppercase;color:' + LIME + ';padding-top:12px">' + esc(orgName) + '</div>'
    + '</td></tr>'
    // Headline on navy: the fundamental's name in lime.
    + '<tr><td align="center" class="jj-pad" bgcolor="' + NAVY + '" style="background:' + NAVY + ';padding:20px 40px 36px">'
    + '<div style="font-family:' + FONT + ';font-size:12px;font-weight:700;letter-spacing:0.2em;text-transform:uppercase;color:#FFFFFF;opacity:0.85">New fundamental released</div>'
    + '<h1 class="jj-h1" style="margin:10px 0 0;font-family:' + FONT + ';font-size:28px;line-height:1.25;font-weight:800;letter-spacing:0.02em;text-transform:uppercase;color:' + LIME + '">' + esc(fundName) + '</h1>'
    + '<div style="font-family:' + FONT + ';font-size:13px;font-weight:700;letter-spacing:0.16em;text-transform:uppercase;color:#FFFFFF;padding-top:10px">is now open</div>'
    + '</td></tr>'
    // Body.
    + '<tr><td class="jj-pad" bgcolor="#FFFFFF" style="background:#FFFFFF;padding:34px 40px 36px">'
    + '<p style="margin:0 0 16px;font-family:' + FONT + ';font-size:15px;line-height:1.6;color:' + INK + '">A new fundamental has been released in <strong>' + esc(orgName) + '</strong>.</p>'
    + '<p style="margin:0 0 26px;font-family:' + FONT + ';font-size:15px;line-height:1.6;color:' + INK + '"><strong>' + esc(fundName) + '</strong> is ready for you in the Playbook. Open it on your phone or computer and start when you are ready.</p>'
    // Button: square, lime, navy text.
    + '<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>'
    + '<td bgcolor="' + LIME + '" style="background:' + LIME + '">'
    + '<a href="' + esc(link) + '" style="display:inline-block;padding:16px 36px;border:1px solid ' + LIME + ';font-family:' + FONT + ';font-size:14px;font-weight:800;letter-spacing:0.16em;text-transform:uppercase;color:' + NAVY + ';text-decoration:none">Open the fundamental</a>'
    + '</td></tr></table>'
    + '</td></tr>'
    // Footer.
    + '<tr><td align="center" bgcolor="' + NAVY + '" style="background:' + NAVY + ';padding:24px 24px 26px">'
    + '<p style="margin:0;font-family:' + FONT + ';font-size:14px;font-weight:700;color:#FFFFFF">Jadin' + bar(LIME) + 'Jones Team</p>'
    + '<p style="margin:6px 0 0;font-family:' + FONT + ';font-size:13px"><a href="' + esc(home) + '" style="color:#FFFFFF;text-decoration:underline">' + esc(home.replace(/^https?:\/\//, '')) + '</a></p>'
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
const getVal = async id => parseVal(await db().collection(COLL).doc(id).get());

async function loadPrograms(orgs) {
  const master = {}, override = {};
  const eds = Array.from(new Set(orgs.map(orgEdition).concat(['y1'])));
  await Promise.all(eds.map(async ed => { master[ed] = await getVal(progKey(ed)).catch(() => null); }));
  await Promise.all(orgs.map(async o => {
    const ed = orgEdition(o);
    override[ed + ':' + o.code] = await getVal(ovKey(ed, o.code)).catch(() => null);
  }));
  return { master, override };
}

/* True when this call owns the send for this marker. */
async function claim(id, data) {
  try { await db().collection(COLL).doc(id).create({ value: JSON.stringify(data) }); return true; }
  catch (e) { return false; }
}

async function run(now) {
  const started = Date.now();
  const site = (env('RELEASE_EMAIL_SITE') || 'https://playbook.jadin-jones.com').replace(/\/+$/, '');
  const replyTo = env('RELEASE_EMAIL_REPLY_TO') || 'charlie@jadin-jones.com';

  const orgs = (await prefix('org:')).map(parseVal).filter(o => o && o.code);
  const programs = await loadPrograms(orgs);
  const seenByCode = {};
  await Promise.all(orgs.map(async o => { seenByCode[o.code] = await getVal('relseen:' + o.code).catch(() => null); }));
  const p = plan(orgs, programs, seenByCode, now);
  await Promise.all(p.changed.map(code =>
    db().collection(COLL).doc('relseen:' + code).set({ value: JSON.stringify(p.seen[code]) })));
  const due = p.due;
  const stats = { due: due.length, held: p.changed.length, sent: 0, failed: 0, already: 0, outOfTime: false };

  for (const r of due) {
    const code = String(r.org.code);
    const [people, revoked] = await Promise.all([prefix('resp:' + code + ':'), prefix('rev:' + code + ':')]);
    const gone = new Set(revoked.map(d => d.id.split(':').slice(2).join(':')));
    const seen = new Set();
    for (const doc of people) {
      if (Date.now() - started > BUDGET_MS) { stats.outOfTime = true; break; }
      const p = parseVal(doc);
      const idkey = doc.id.split(':').slice(2).join(':');
      const to = lower(p && p.email);
      if (!p || !idkey || idkey === '__preview__' || gone.has(idkey)) continue;
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to) || seen.has(to)) continue;
      seen.add(to);
      const mark = 'relmail:' + code + ':' + r.m.id + ':' + idkey;
      if (!await claim(mark, { sentAt: now, to })) { stats.already++; continue; }
      const mail = render({
        orgName: r.org.name || code,
        fundName: r.m.name || r.m.id,
        link: site + '/?go=' + encodeURIComponent('rel:' + code + ':' + r.m.id),
        site
      });
      try {
        await sendMail({ to, subject: mail.subject, text: mail.text, html: mail.html, replyTo, fromName: FROM_NAME });
        stats.sent++;
      } catch (e) {
        stats.failed++;
        console.error('release-email send failed', code, r.m.id, e.message);
        await db().collection(COLL).doc(mark).delete().catch(() => {});
      }
    }
    if (stats.outOfTime) break;
  }
  return stats;
}

exports.handler = async function () {
  if (env('RELEASE_EMAIL_OFF') === '1') return { statusCode: 200, body: 'off' };
  if (env('FIREBASE_PROJECT_ID').replace(/["']/g, '') !== LIVE_PROJECT && env('RELEASE_EMAIL_ON') !== '1')
    return { statusCode: 200, body: 'not the live project' };
  const missing = missingEnv().concat(missingMailEnv());
  if (missing.length) { console.error('release-email: missing env ' + missing.join(', ')); return { statusCode: 500, body: 'not configured' }; }
  try {
    const stats = await run(Date.now());
    console.log('release-email', JSON.stringify(stats));
    return { statusCode: 200, body: JSON.stringify(stats) };
  } catch (e) {
    console.error('release-email failed', e && e.message);
    return { statusCode: 500, body: 'failed' };
  }
};

// For the tests in test/release-email.
exports._test = { centralAt, nextCentralHour, mailAt, plan, modulesFor, render, WINDOW, HOLD };
