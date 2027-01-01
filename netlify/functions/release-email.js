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
 * Mail goes out at 7:00am Central on the release date and at no other time.
 * A release is only mailed inside WINDOW (the hour from 7:00am), which is
 * there so a big group, or a send that failed, can be finished by the runs
 * that follow. A date set after that hour has passed mails nobody. A date
 * set for today while the hour is still running does mail straight away.
 *
 * Each person is mailed once per fundamental: relmail:CODE:FUND:IDKEY is
 * written before the send and removed again if the send fails.
 *
 * rellog:CODE:FUND keeps who it went to, for the admin's organization page
 * (netlify/functions/release-email-log.js): everyone the mail server took the
 * message for, everyone it refused and why, and members with no usable email
 * address. "Sent" means our mail server accepted it; a bounce or a spam
 * filter further on is not seen here.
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
const WINDOW = 60 * 60 * 1000;           // mail only in the hour from 7:00am Central
const CATCHUP = 12 * 60 * 60 * 1000;     // ...but a send that already started keeps going until everyone has it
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

/* ---------- early access for one organization inside a community ----------
   org:CODE.earlyByOrg = { "Foth": "2027-01-04" } (Studio, Settings). From 7:00am
   Central on that date the members from that represented organization have every
   fundamental open (the app does this itself) and are mailed ONCE, here. Their
   own regular release emails are then skipped, because they have long since been
   told. Everyone else follows the dates above, unchanged. A member belongs to
   the organization whose first word their email domain starts with (the same
   rule as the Scoreboard and the app); two matches or none: no early access. */
function orgFromEmail(email, names) {
  const dom = lower(email).split('@')[1] || '';
  const label = dom.split('.')[0].replace(/[^a-z0-9]/g, '');
  if (!label) return '';
  const hits = (names || []).filter(n => {
    const first = String(n).toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)[0] || '';
    return first.length >= 2 && label.indexOf(first) === 0;
  });
  return hits.length === 1 ? hits[0] : '';
}
const orgNames = org => (Array.isArray(org && org.orgsList) ? org.orgsList : [])
  .map(o => String((o && o.name) || o || '').trim()).filter(Boolean);
/* The instant this represented organization's early access opens, or null. */
function earlyAtFor(org, name) {
  const d = org && org.earlyByOrg && org.earlyByOrg[name];
  return d ? centralAt(d, RELEASE_HOUR) : null;
}
/* Early-access mailings due now: [{ org, name, at }]. */
function earlyPlan(orgs, now, started) {
  const due = [];
  orgs.forEach(org => {
    const code = String(org.code || '');
    if (!code || TT_PROGRAMS.indexOf(code) >= 0 || /^SAMPLE/i.test(code) || !org.earlyByOrg) return;
    orgNames(org).forEach(name => {
      const at = earlyAtFor(org, name);
      const slug = String(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
      if (at != null && now >= at && (now - at < WINDOW || (now - at < CATCHUP && started && started.has(code + ':early-' + slug)))) due.push({ org, name, at });
    });
  });
  return due;
}
/* True when this person's organization was opened early before this release. */
function toldEarly(org, email, at, fundId) {
  const mine = orgFromEmail(email, orgNames(org));
  if (!mine) return false;
  const e = earlyAtFor(org, mine);
  if (e == null || e > at) return false;
  /* An early date that opened only some fundamentals told them about those
     alone; the rest still get their regular release email. */
  const only = earlyOnlyFor(org, mine);
  return !only.length || only.indexOf(fundId) >= 0;
}
/* org:CODE.earlyOnly = { "Foth": ["energy", ...] } narrows early access to those
   fundamentals; none listed means every fundamental. */
function earlyOnlyFor(org, name) {
  const l = org && org.earlyOnly && org.earlyOnly[name];
  return Array.isArray(l) ? l.filter(Boolean) : [];
}

/* Works out what is due at `now`: [{ org, m, at }]. */
function plan(orgs, programs, now, started) {
  const due = [];
  orgs.forEach(org => {
    const code = String(org.code || '');
    if (!code || TT_PROGRAMS.indexOf(code) >= 0 || /^SAMPLE/i.test(code)) return;
    const ed = orgEdition(org);
    const master = programs.master[ed] || (ed === 'y2' ? programs.master.y1 : null);
    if (!master) return;
    modulesFor(master, programs.override[ed + ':' + code]).forEach(m => {
      const at = mailAt(org, m);
      if (at != null && now >= at && (now - at < WINDOW || (now - at < CATCHUP && started && started.has(code + ':' + m.id)))) due.push({ org, m, at });
    });
  });
  return due;
}

function render({ orgName, fundName, link, site, contact, subject: subjectIn, eyebrow, lede, button }) {
  const mail = String(contact || 'charlie@jadin-jones.com');
  const NAVY = '#033266', LIME = '#D9E244', INK = '#1D2B3A', MUTE = '#6B7A8C', PAGE = '#F4F6F9';
  const FONT = 'Montserrat,Arial,Helvetica,sans-serif';
  const home = String(site || 'https://playbook.jadin-jones.com').replace(/\/+$/, '');
  const subject = subjectIn || (fundName + ' is now open in ' + orgName);
  const eyebrowT = eyebrow || 'New fundamental', ledeT = lede || ('Now open in ' + orgName + '.'), buttonT = button || 'Open the fundamental';
  const text = [
    subjectIn ? fundName : (fundName + ' is now open.'),
    '',
    lede ? lede : ('Now open in ' + orgName + ':'),
    link,
    '',
    'Viewing on your phone? The link may open in your browser. If you added the Playbook to your home screen, open that icon and go to the Playbook tab.',
    '',
    'Questions? Contact ' + mail,
    'Jadin | Jones Team'
  ].join('\n');
  const html = '<!doctype html><html lang="en"><head><meta charset="utf-8">'
    + '<meta name="viewport" content="width=device-width,initial-scale=1">'
    + '<title>' + esc(subject) + '</title>'
    + '<link href="https://fonts.googleapis.com/css2?family=Montserrat:wght@400;600;800&display=swap" rel="stylesheet">'
    + '<!--[if mso]><style>*{font-family:Arial,Helvetica,sans-serif!important}</style><![endif]-->'
    + '<style>@media (max-width:480px){.jj-pad{padding-left:24px!important;padding-right:24px!important}.jj-h1{font-size:24px!important}}</style>'
    + '</head><body style="margin:0;padding:0;background:' + PAGE + '">'
    + '<div style="display:none;max-height:0;overflow:hidden;opacity:0;mso-hide:all">' + esc(subjectIn ? ledeT : (fundName + ' is now open in ' + orgName + '.')) + '</div>'
    + '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="' + PAGE + '" style="background:' + PAGE + '">'
    + '<tr><td align="center" style="padding:28px 12px">'
    + '<table role="presentation" width="520" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:520px">'
    // Logo strip.
    + '<tr><td align="center" bgcolor="' + NAVY + '" style="background:' + NAVY + ';padding:22px 24px">'
    + '<img src="' + esc(home) + '/assets/jj-lockup.png" width="150" alt="JADIN | JONES" style="display:block;width:150px;max-width:100%;height:auto;border:0;outline:none;margin:0 auto;'
    + 'font-family:' + FONT + ';font-size:14px;font-weight:800;letter-spacing:0.22em;color:#FFFFFF;text-align:center">'
    + '</td></tr>'
    // One message, one button.
    + '<tr><td align="center" class="jj-pad" bgcolor="#FFFFFF" style="background:#FFFFFF;padding:44px 40px 46px">'
    + '<div style="font-family:' + FONT + ';font-size:11px;font-weight:600;letter-spacing:0.2em;text-transform:uppercase;color:' + MUTE + '">' + esc(eyebrowT) + '</div>'
    + '<h1 class="jj-h1" style="margin:12px 0 0;font-family:' + FONT + ';font-size:30px;line-height:1.2;font-weight:800;color:' + NAVY + '">' + esc(fundName) + '</h1>'
    + '<p style="margin:12px 0 30px;font-family:' + FONT + ';font-size:15px;line-height:1.5;color:' + INK + '">' + esc(ledeT) + '</p>'
    + '<table role="presentation" cellpadding="0" cellspacing="0" border="0" align="center"><tr>'
    + '<td bgcolor="' + LIME + '" style="background:' + LIME + '">'
    + '<a href="' + esc(link) + '" style="display:inline-block;padding:15px 34px;border:1px solid ' + LIME + ';font-family:' + FONT + ';font-size:14px;font-weight:800;color:' + NAVY + ';text-decoration:none">' + esc(buttonT) + '</a>'
    + '</td></tr></table>'
    + '</td></tr>'
    // Quiet sign-off.
    + '<tr><td align="center" style="padding:18px 24px 0">'
    + '<p style="margin:0 0 10px;font-family:' + FONT + ';font-size:12px;line-height:1.6;color:' + MUTE + '"><b style="color:' + INK + '">Viewing on your phone?</b> This button may open in your browser. If you added the Playbook to your home screen, open that icon and go to the Playbook tab.</p>'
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

/* Mails one release to the people who have not had it yet. Used by the
   schedule and by the admin's Send now button (sendNow below). Returns the
   log of this pass. */
async function mailRelease(r, now, started, site, replyTo, stats) {
  const code = String(r.org.code);
  const [people, revoked] = await Promise.all([prefix('resp:' + code + ':'), prefix('rev:' + code + ':')]);
  const gone = new Set(revoked.map(d => d.id.split(':').slice(2).join(':')));
  const seen = new Set();
  const log = { sent: {}, failed: {}, skipped: [] };
  for (const doc of people) {
    if (Date.now() - started > BUDGET_MS) { stats.outOfTime = true; break; }
    const p = parseVal(doc);
    const idkey = doc.id.split(':').slice(2).join(':');
    const to = lower(p && p.email);
    if (!p || !idkey || idkey === '__preview__' || /^sample-/.test(idkey) || gone.has(idkey) || p.noNotify) continue;   // noNotify: emergency logins get no mail
    const name = String(p.name || '').slice(0, 80);
    if (to && toldEarly(r.org, to, r.at, r.m.id)) continue;   // mailed when their early access opened
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to)) {
      log.skipped.push({ name: name || idkey, why: to ? 'Email address is not valid: ' + to.slice(0, 80) : 'No email address on record' });
      continue;
    }
    if (seen.has(to)) continue;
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
      log.sent[to] = { name, t: Date.now() };
    } catch (e) {
      stats.failed++;
      log.failed[to] = { name, t: Date.now(), why: String((e && (e.response || e.message)) || 'Send failed').replace(/[\r\n]+/g, ' ').slice(0, 200) };
      console.error('release-email send failed', code, r.m.id, e.message);
      await db().collection(COLL).doc(mark).delete().catch(() => {});
    }
  }
  await saveLog(code, r, log, !stats.outOfTime).catch(e => console.error('release-email log failed', code, r.m.id, e.message));
  return log;
}

async function run(now) {
  const started = Date.now();
  const site = (env('RELEASE_EMAIL_SITE') || 'https://playbook.jadin-jones.com').replace(/\/+$/, '');
  const replyTo = env('RELEASE_EMAIL_REPLY_TO') || 'charlie@jadin-jones.com';

  const orgs = (await prefix('org:')).map(parseVal).filter(o => o && o.code);
  const programs = await loadPrograms(orgs);
  /* Sends that already began (they have a log): a big group can take more than
     one 10-minute run, so these keep going past the hour until nobody is left. */
  const started0 = new Set((await prefix('rellog:')).map(d => d.id.slice('rellog:'.length)));
  const due = plan(orgs, programs, now, started0);
  const stats = { due: due.length, sent: 0, failed: 0, already: 0, outOfTime: false };

  for (const r of due) {
    await mailRelease(r, now, started, site, replyTo, stats);
    if (stats.outOfTime) break;
  }
  await runEarly(orgs, now, started, site, replyTo, stats, started0);
  return stats;
}

/* One email per person when their organization's early access opens. */
async function runEarly(orgs, now, started, site, replyTo, stats, started0) {
  stats.early = { due: 0, sent: 0, failed: 0 };
  for (const r of earlyPlan(orgs, now, started0)) {
    stats.early.due++;
    const code = String(r.org.code), names = orgNames(r.org);
    const [people, revoked] = await Promise.all([prefix('resp:' + code + ':'), prefix('rev:' + code + ':')]);
    const gone = new Set(revoked.map(d => d.id.split(':').slice(2).join(':')));
    const seen = new Set();
    const slug = String(r.name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
    const log = { sent: {}, failed: {}, skipped: [] };
    for (const doc of people) {
      if (Date.now() - started > BUDGET_MS) { stats.outOfTime = true; break; }
      const p = parseVal(doc);
      const idkey = doc.id.split(':').slice(2).join(':');
      const to = lower(p && p.email);
      if (!p || !idkey || idkey === '__preview__' || /^sample-/.test(idkey) || gone.has(idkey) || p.noNotify) continue;
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to) || orgFromEmail(to, names) !== r.name || seen.has(to)) continue;
      seen.add(to);
      const mark = 'relmail:' + code + ':early-' + slug + ':' + idkey;
      if (!await claim(mark, { sentAt: now, to })) continue;
      const mail = render({
        orgName: r.org.name || code, fundName: 'Early access is open', link: site + '/', site,
        subject: 'Early access to the Playbook is open for ' + r.name,
        eyebrow: 'Early access', lede: (earlyOnlyFor(r.org, r.name).length ? 'New fundamentals are now open for ' : 'Every fundamental is now open for ') + r.name + ' in ' + (r.org.name || code) + '.',
        button: 'Open the Playbook'
      });
      const name = String(p.name || '').slice(0, 80);
      try {
        await sendMail({ to, subject: mail.subject, text: mail.text, html: mail.html, replyTo, fromName: FROM_NAME });
        stats.early.sent++; log.sent[to] = { name, t: Date.now() };
      } catch (e) {
        stats.early.failed++;
        log.failed[to] = { name, t: Date.now(), why: String((e && (e.response || e.message)) || 'Send failed').replace(/[\r\n]+/g, ' ').slice(0, 200) };
        console.error('release-email early send failed', code, r.name, e.message);
        await db().collection(COLL).doc(mark).delete().catch(() => {});
      }
    }
    await saveLog(code, { org: r.org, at: r.at, m: { id: 'early-' + slug, name: 'Early access: ' + r.name } }, log, !stats.outOfTime)
      .catch(e => console.error('release-email early log failed', code, r.name, e.message));
    if (stats.outOfTime) break;
  }
}

/* Folds one run's results into rellog:CODE:FUND. A person who failed earlier
   and has now been sent to moves to sent. `skipped` is replaced only when the
   run got through the whole group. */
function mergeLog(old, r, log, whole, now) {
  const out = {
    code: String(r.org.code), orgName: r.org.name || String(r.org.code),
    fundId: r.m.id, fundName: r.m.name || r.m.id, at: r.at, updated: now,
    sent: Object.assign({}, old && old.sent), failed: Object.assign({}, old && old.failed),
    skipped: whole ? log.skipped : ((old && old.skipped) || log.skipped)
  };
  Object.keys(log.failed).forEach(k => { if (!out.sent[k]) out.failed[k] = log.failed[k]; });
  Object.keys(log.sent).forEach(k => { out.sent[k] = log.sent[k]; delete out.failed[k]; });
  return out;
}
async function saveLog(code, r, log, whole) {
  const id = 'rellog:' + code + ':' + r.m.id;
  const old = await getVal(id).catch(() => null);
  if (old && !Object.keys(log.sent).length && !Object.keys(log.failed).length && !whole) return;
  await db().collection(COLL).doc(id).set({ value: JSON.stringify(mergeLog(old, r, log, whole, Date.now())) });
}

/* The admin's Send now button (netlify/functions/release-email-send.js): mails
   one fundamental's release email to everyone in the organization who has not
   had it, right away, outside the 7:00am hour. Safe to press twice: the
   per-person marker means nobody gets it a second time. Refuses a fundamental
   that has not opened for the organization yet. */
async function sendNow(code, fundId) {
  const now = Date.now(), started = Date.now();
  const site = (env('RELEASE_EMAIL_SITE') || 'https://playbook.jadin-jones.com').replace(/\/+$/, '');
  const replyTo = env('RELEASE_EMAIL_REPLY_TO') || 'charlie@jadin-jones.com';
  const org = await getVal('org:' + code);
  if (!org || !org.code) return { error: 'That organization was not found', status: 404 };
  if (TT_PROGRAMS.indexOf(code) >= 0 || /^SAMPLE/i.test(code)) return { error: 'This program sends no release emails', status: 400 };
  const programs = await loadPrograms([org]);
  const ed = orgEdition(org);
  const master = programs.master[ed] || (ed === 'y2' ? programs.master.y1 : null);
  const m = modulesFor(master, programs.override[ed + ':' + code]).find(x => x.id === fundId);
  if (!m || ALWAYS_ON.indexOf(m.id) >= 0) return { error: 'That fundamental has no release email', status: 400 };
  const forced = !!(org.forceUnlocked && org.forceUnlocked[m.id]);
  const at = mailAt(org, m);
  if (!forced && !(at != null && at <= now)) return { error: m.name + ' has not opened for this organization yet. Set its date to today or earlier, or flip it to Unlocked, and save first.', status: 409 };
  const stats = { sent: 0, failed: 0, already: 0, outOfTime: false };
  const log = await mailRelease({ org, m, at: now }, now, started, site, replyTo, stats);
  return { ok: true, fundName: m.name || m.id, sent: stats.sent, failed: stats.failed, already: stats.already,
    noEmail: (log.skipped || []).length, outOfTime: stats.outOfTime };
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
exports.sendNow = sendNow;
exports._test = { orgFromEmail, earlyPlan, toldEarly, earlyOnlyFor, centralAt, nextCentralHour, mailAt, plan, modulesFor, render, mergeLog, WINDOW, CATCHUP };
