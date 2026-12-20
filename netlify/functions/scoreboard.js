/* The community scoreboard for one program (Lucas's "Playbook scoreboard
 * spec", version 1): wins anyone in the program can log, one commitment per
 * leader per month, and the board everyone in the program sees.
 *
 * Off unless an admin turns it on for the program (org:CODE.scoreboardEnabled,
 * the Studio's "Scoreboard is ON" switch).
 *
 * GET  /api/scoreboard?code=CODE          the board, for a member of CODE
 * POST /api/scoreboard { action, code, ... }
 *   'win'         { text, num?, unit?, fund?, team? }   log a win
 *   'win-edit'    { id, text, num?, unit?, fund? }      own win, first 24 hours
 *   'win-delete'  { id }                                own win, first 24 hours
 *   'commit'      { text, team? }   this month's commitment: once, then locked
 *   'pulse'       { value }         halfway through the month: 'on' (on track)
 *                 or 'behind', for this month's commitment
 *   'rate'        { rating, note? } last month's commitment: green (done),
 *                 yellow (partly done) or red (missed), once
 *   admins only:
 *   'hide'        { id, hidden }    take a win off the board (or put it back)
 *   'commit-fix'  { idkey, text }   correct someone's commitment for this month
 *   'rate-fix'    { idkey, rating } correct (or, with '', clear) someone's rating
 *                 of last month's commitment
 *   'import'      { entries: [{ idkey, rating?, commit? }] }   from the Zoom
 *                 chat: fills in what a leader has not entered themselves
 *   'settings'    { fundamental?, buffalo?, goals?, teams? }
 *
 * Everything is kept in one record, sb:CODE, that only these functions touch
 * (firestore.rules gives members no access to it), so a member can change
 * nothing but their own entries and every rule here is enforced on the
 * server. Changes go through a transaction: fifty people logging a win in the
 * same minute all land.
 *
 * A leader's team is one of the program's organizations (org:CODE.orgsList).
 * An admin's assignment wins; otherwise it is worked out from the email
 * address (grande.com -> "Grande Cheese Company"); otherwise the member
 * picks it the first time they log something.
 *
 * Env: FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL, FIREBASE_PRIVATE_KEY.
 */
const { admin, db, auth, missingEnv, tokenFailure } = require('../lib/firebase-admin');
const { isMicrosoft, isConfirmed } = require('../lib/ms-verify');
const { withCors } = require('../lib/http');
const { ADMINS } = require('../lib/admins');

const COLL = 'jj_playbook';
const HDR = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
const reply = (statusCode, body) => ({ statusCode, headers: HDR, body: JSON.stringify(body) });

const WIN_MAX = 140, COMMIT_MAX = 160, EDIT_MS = 24 * 3600 * 1000, WINS_PER_DAY = 20, FEED = 300;
const UNITS = ['', 'dollars', 'count', 'percent'];
const RATINGS = ['green', 'yellow', 'red'];
/* How much a scored month counts toward "kept" (new design): Done 1, Partly
   done a half, Missed nothing. A Missed or Partly done month that was won
   back on the next call (finished late, the 'late' action on the scoring
   link) counts as kept. The rating itself is never rewritten. */
const LATE_CREDIT = 1;
const creditOf = x => !x || !x.set ? 0 : x.rating === 'green' ? 1 : x.late ? LATE_CREDIT : x.rating === 'yellow' ? 0.5 : 0;

const cleanCode = s => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12);
const slug = s => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
const lower = e => String(e || '').trim().toLowerCase();
const oneLine = (t, max) => String(t == null ? '' : t).replace(/\s+/g, ' ').trim().slice(0, max);
const arr = a => (Array.isArray(a) ? a : []);
const obj = o => (o && typeof o === 'object' && !Array.isArray(o) ? o : {});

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

/* ---- dates: the board runs on Central time, like the release emails ---- */
function centralParts(ms) {
  const f = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit' });
  const p = {}; f.formatToParts(new Date(ms)).forEach(x => { p[x.type] = x.value; });
  return { y: +p.year, m: +p.month, d: +p.day };
}
const pad = n => String(n).padStart(2, '0');
const monthOf = ms => { const c = centralParts(ms); return c.y + '-' + pad(c.m); };
const dayOf = ms => { const c = centralParts(ms); return c.y + '-' + pad(c.m) + '-' + pad(c.d); };
const quarterOf = ms => { const c = centralParts(ms); return c.y + '-Q' + (Math.floor((c.m - 1) / 3) + 1); };
/* The four months shown as dots: this one and the three before it. */
function monthsBack(ms, n) {
  const c = centralParts(ms), out = [];
  for (let i = n - 1; i >= 0; i--) { let y = c.y, m = c.m - i; while (m < 1) { m += 12; y--; } out.push(y + '-' + pad(m)); }
  return out;
}

/* ---- teams ---- */
function teamNames(org) {
  return arr(org && org.orgsList).map(o => oneLine(o && (o.name || o), 80)).filter(Boolean);
}
/* "bhess@badgerminingcorp.com" -> "Badger Mining Corporation": the address's
   domain starts with the team's first word. Two teams that both match, or
   none, give ''. */
function teamFromEmail(email, names) {
  const dom = lower(email).split('@')[1] || '';
  const label = dom.split('.')[0].replace(/[^a-z0-9]/g, '');
  if (!label) return '';
  const hits = names.filter(n => {
    const first = String(n).toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)[0] || '';
    return first.length >= 2 && label.indexOf(first) === 0;
  });
  return hits.length === 1 ? hits[0] : '';
}
function teamOf(sb, names, idkey, email) {
  const set = obj(sb.teams)[idkey];
  if (set && names.indexOf(set) >= 0) return set;
  return teamFromEmail(email, names);
}

/* ---- who is calling ---- */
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
  if (!org.scoreboardEnabled) return { refuse: reply(404, { error: 'This program has no scoreboard', code: 'off' }) };
  return { email, idkey, isAdmin, org, name: oneLine((own && own.name) || '', 80), group: String((own && own.smallGroup) || '') };
}

/* The leaders of the program: everyone with a record and a name, less
   revoked people and preview/sample records. Kept for a minute per function
   instance so a board that refreshes every few seconds reads it once. */
const rosterCache = {};
async function roster(code, now) {
  const hit = rosterCache[code];
  if (hit && now - hit.at < 60000) return hit.list;
  const keys = new Set(), emails = new Set();
  (await prefix('rev:' + code + ':')).forEach(d => {
    const v = parseVal(d); if (!v) return;
    keys.add(d.id.split(':')[2]);
    [v.email].concat(arr(v.emails)).map(lower).filter(Boolean).forEach(e => emails.add(e));
  });
  const list = [];
  (await prefix('resp:' + code + ':')).forEach(d => {
    const parts = d.id.split(':'); if (parts.length !== 3) return;
    const k = parts[2], r = parseVal(d);
    if (!r || !r.name || k === '__preview__' || /^sample-/.test(k)) return;
    if (keys.has(k) || (r.email && emails.has(lower(r.email)))) return;
    /* The profile picture they added on My Profile (a small JPEG kept on
       their own record), for the faces beside wins. */
    const face = typeof r.avatar === 'string' && /^data:image\//.test(r.avatar) && r.avatar.length < 90000 ? r.avatar : '';
    list.push({ idkey: k, name: oneLine(r.name, 80), email: lower(r.email), group: String(r.smallGroup || ''), face });
  });
  list.sort((a, b) => a.name.localeCompare(b.name));
  rosterCache[code] = { at: now, list };
  return list;
}

/* When this month's first session starts for one member: sessions for the
   whole program, plus those of their own small group where a program has
   them (a Champion's Circle). Someone in both groups follows the earlier.
   The session list is kept for a minute per function instance. */
const sessionCache = {};
async function sessionAt(code, now, group) {
  let hit = sessionCache[code];
  if (!hit || now - hit.at >= 60000) {
    hit = sessionCache[code] = { at: now, list: arr(parseVal(await db().collection(COLL).doc('events:' + code).get())) };
  }
  const m = monthOf(now), mine = String(group || '');
  return hit.list.filter(e => { const g = (e && e.group) || 'all'; return g === 'all' || mine === 'both' || g === mine; })
    .map(e => Number(e && e.startsAt) || 0).filter(t => t && monthOf(t) === m).sort((a, b) => a - b)[0] || 0;
}
const DEV_PROJECT = 'jj-playbook-dev';
const sbRef = code => db().collection(COLL).doc('sb:' + code);
const blank = () => ({ v: 1, wins: [], commits: {}, teams: {}, goals: {}, fundamental: '', buffalo: '' });
function shape(v) {
  const s = Object.assign(blank(), obj(v));
  s.wins = arr(s.wins); s.commits = obj(s.commits); s.teams = obj(s.teams); s.goals = obj(s.goals); s.asks = obj(s.asks);
  return s;
}
async function readSb(code) { return shape(parseVal(await sbRef(code).get())); }
/* Read, change, write: fn(sb) returns a reply to refuse, or nothing to save. */
async function change(code, fn) {
  let refused = null;
  await db().runTransaction(async tx => {
    const sb = shape(parseVal(await tx.get(sbRef(code))));
    refused = fn(sb) || null;
    if (!refused) tx.set(sbRef(code), { value: JSON.stringify(sb) });
  });
  return refused;
}

function numOf(n) {
  if (n === '' || n == null) return null;
  const x = Number(String(n).replace(/[$,%\s]/g, ''));
  return isFinite(x) && Math.abs(x) < 1e12 ? Math.round(x * 100) / 100 : null;
}
function winFields(body) {
  const text = oneLine(body.text, WIN_MAX);
  const num = numOf(body.num);
  const unit = num == null ? '' : (UNITS.indexOf(String(body.unit || '')) >= 0 ? String(body.unit || '') : '');
  return { text, num, unit, fund: oneLine(body.fund, 60) };
}

/* ---- the monthly check-in ----
   A program can set when its check-in opens (org.checkinAt, the start of the
   monthly call). For that month:
     before  nobody rates or commits yet
     open    from that moment to the end of that Central-time day: rate last
             month and set this month, and change either as often as you like
     after   the rest of the month: anyone who missed it can still do each
             once, but nothing can be changed (an admin can fix one)
   With no time set, or one left over from an earlier month or set for a
   later one, the once-only rules apply all month ('none'). */
function checkin(org, now) {
  /* The time set in the Studio wins; without one for this month, the check-in
     opens when this month's session starts (Resources, Session Dates). */
  /* Off unless the program has the check-in switched on (the Studio's
     "Monthly check-in" switch): then the once-only rules apply, as before. */
  if (!org || !org.checkinOn) return { at: 0, state: 'none' };
  /* By default nothing opens by itself: an admin sends the score check-in and
     the new-commitment step when the call reaches them ('ask', below). The
     Studio's "open automatically" switch brings the timed opening back. */
  if (!org.checkinAuto) return { at: 0, state: 'none' };
  const set = Number(org && org.checkinAt) || 0, ses = Number(org && org._sessionAt) || 0;
  const at = (set && monthOf(set) === monthOf(now)) ? set : (ses && monthOf(ses) === monthOf(now)) ? ses : set;
  if (!at || monthOf(at) !== monthOf(now)) return { at: at > now ? at : 0, state: 'none' };
  if (now < at) return { at, state: 'before' };
  return { at, state: dayOf(at) === dayOf(now) ? 'open' : 'after' };
}

/* ---- the halfway check ----
   About two weeks after the month's check-in (the 15th when there was none,
   never later than the 25th), each leader with a commitment is asked one
   thing: on track, or behind. */
function halfDay(org, now) {
  const ci = checkin(org, now);
  /* Sent by hand: two weeks after the new-commitment step went out. */
  const sent = Number(org && org._askAt) || 0;
  if (ci.state === 'none') return (sent && monthOf(sent) === monthOf(now)) ? Math.min(centralParts(sent).d + 14, 25) : 15;
  return Math.min(centralParts(ci.at).d + 14, 25);
}
/* What an admin has sent this month: { rate: when, commit: when }. */
const asksOf = (sb, now) => { const a = obj(obj(sb.asks)[monthOf(now)]); return { rate: Number(a.rate) || 0, commit: Number(a.commit) || 0 }; };
const withAsk = (org, sb, now) => Object.assign({}, org, { _askAt: asksOf(sb, now).commit });
const pastHalf = (org, now) => !!(org && org.checkinOn) && centralParts(now).d >= halfDay(org, now);
const PULSE = ['on', 'behind'];

/* Commitments kept (new design only): of the commitments set in the months
   before this one, how many were scored Done. A month is scored once, on the
   call, so the count is a finished record. Teams rank by the plain share,
   kept / set; nothing is adjusted for team size. */
function keptOf(teams, pastOf) {
  teams.forEach(t => {
    t.kept = 0; t.possible = 0;
    t.leaders.forEach(l => { const p = pastOf(l).filter(x => x.set); t.possible += p.length; t.kept += p.reduce((a, x) => a + creditOf(x), 0); });
    t.raw = t.possible ? Math.round(t.kept * 100 / t.possible) : null;
    t.score = t.raw;
  });
}

/* A celebration reaches the win's owner as a phone notification. Never holds
   up the celebration: a failure is logged and ignored. Tests swap the sender. */
let cheerPush = null;
async function tellCheer(code, c, t) {
  if (!t) return;
  try {
    const send = cheerPush || require('../lib/momentum').pushEach;
    const site = cheerPush ? 'https://x' : require('../lib/momentum').siteUrl();
    const go = 'sbwins:' + code, who = oneLine(c.name, 60) || 'Someone';
    const text = oneLine(t.text, 110);
    await send([{ idkey: t.idkey, title: who + ' celebrated your win', body: text ? '\u201c' + text + '\u201d' : 'Tap to see it.',
      link: site + '/?go=' + encodeURIComponent(go), go, tag: 'jj-cheer' }]);
  } catch (e) { console.error('cheer push failed', code, e && e.message); }
}

/* ---- the board ---- */
function board(c, sb, people, now) {
  const names = teamNames(c.org);
  /* The new design (the Studio's "New Scoreboard design" switch, org.sbDesign2)
     shows a year of months; the original shows four past months and this one. */
  const v2 = !!(c.org && c.org.sbDesign2);
  const month = monthOf(now), quarter = quarterOf(now), months = monthsBack(now, v2 ? 12 : 5);
  const live = sb.wins.filter(w => w && !w.hidden);
  const inQuarter = live.filter(w => quarterOf(w.at) === quarter);
  const byLeader = {}; inQuarter.forEach(w => { byLeader[w.idkey] = (byLeader[w.idkey] || 0) + 1; });
  const thisMonth = obj(sb.commits[month]);
  /* Last month's commitments are the ones being rated now. On track is the
     share of those rated so far that came out green. */
  const prev = months[months.length - 2], lastMonth = obj(sb.commits[prev]);
  const rated = Object.keys(lastMonth).filter(k => RATINGS.indexOf(lastMonth[k].rating) >= 0);
  const onTrack = rated.length ? Math.round(rated.filter(k => lastMonth[k].rating === 'green').length * 100 / rated.length) : null;
  const teams = names.map(n => ({ name: n, goal: oneLine(sb.goals[n], 200), wins: 0, set: 0, leaders: [] }));
  const at = {}; teams.forEach(t => { at[t.name] = t; });
  const unassigned = [];
  people.forEach(p => {
    const t = teamOf(sb, names, p.idkey, p.email);
    const lm = lastMonth[p.idkey];
    const row = { idkey: p.idkey, name: p.name, commit: (thisMonth[p.idkey] || {}).text || '', pulse: (thisMonth[p.idkey] || {}).pulse || '',
      last: (lm && lm.rating) || '',
      wins: byLeader[p.idkey] || 0,
      months: months.map(m => { const e = obj(sb.commits[m])[p.idkey]; return { m, set: !!(e && e.text), rating: (e && e.rating) || '', text: (e && e.text) || '', late: !!(e && e.late) }; }) };
    /* A leader's follow-through: of the commitments they set in the four
       months before this one, the share rated green. Streak: greens in a row,
       counting back from the latest of those commitments. */
    const past = row.months.slice(0, -1).filter(x => x.set);
    row.set4 = past.length; row.green4 = past.filter(x => x.rating === 'green').length;
    row.ft = past.length ? Math.round(row.green4 * 100 / past.length) : null;
    row.streak = 0; for (let i = past.length - 1; i >= 0 && past[i].rating === 'green'; i--) row.streak++;
    if (t && at[t]) { at[t].leaders.push(row); at[t].wins += row.wins; if (row.commit) at[t].set++; }
    else unassigned.push({ idkey: p.idkey, name: p.name });
  });
  /* Follow-through: the share of a team's leaders whose commitment from last
     month came out green. Someone who set none, or has not rated it, counts
     against the team, so a team of one cannot outrank a team of eleven on a
     single green. Empty until anyone has a commitment from last month. */
  const anyLast = Object.keys(lastMonth).some(k => lastMonth[k] && lastMonth[k].text);
  teams.forEach(t => {
    t.green = t.leaders.filter(l => l.last === 'green').length;
    t.ft = anyLast && t.leaders.length ? Math.round(t.green * 100 / t.leaders.length) : null;
  });
  const share = ls => { const n = ls.reduce((a, l) => a + l.set4, 0); return n ? Math.round(ls.reduce((a, l) => a + l.green4, 0) * 100 / n) : null; };
  teams.forEach(t => { t.ft4 = share(t.leaders); });
  const ftAll = share(teams.reduce((a, t) => a.concat(t.leaders), []));
  /* Commitments kept, by team (new design only): see keptOf. */
  if (v2) keptOf(teams, l => l.months.slice(0, -1));
  const byFt = teams.filter(t => t.ft != null && t.ft > 0).sort((x, y) => y.ft - x.ft || y.green - x.green || x.name.localeCompare(y.name));
  const ci = checkin(c.org, now);
  const teamByKey = {}; teams.forEach(t => t.leaders.forEach(l => { teamByKey[l.idkey] = t.name; }));
  const myTeam = teamByKey[c.idkey] || '';
  /* The quarter's wins, newest first: the app shows them as Mine, My team or
     Everyone. A win stays under the team it was logged for. */
  const feed = inQuarter.slice().sort((a, b) => b.at - a.at).slice(0, FEED).map(w => ({
    id: w.id, text: w.text, num: w.num == null ? null : w.num, unit: w.unit || '', fund: w.fund || '',
    name: w.name || '', team: w.team || '', who: w.idkey || '', at: w.at, mine: w.idkey === c.idkey,
    canEdit: w.idkey === c.idkey && now - w.at < EDIT_MS,
    cheers: arr(w.cheers).length, cheered: arr(w.cheers).indexOf(c.idkey) >= 0 }));
  const on = !!(c.org && c.org.checkinOn), asks = on ? asksOf(sb, now) : { rate: 0, commit: 0 };
  const out = { ok: true, code: c.code, now, month, months, teamNames: names, teams, v2,
    /* How the check-in reaches people: 'off', 'auto' (opens at the session),
       or 'send' (an admin sends each step), and what has been sent. */
    mode: !on ? 'off' : (c.org.checkinAuto ? 'auto' : 'send'), ask: asks,
    totals: { wins: inQuarter.length, today: live.filter(w => dayOf(w.at) === dayOf(now)).length,
      leaders: teams.reduce((n, t) => n + t.leaders.length, 0),
      committed: teams.reduce((n, t) => n + t.set, 0), ft4: ftAll, onTrack, rated: rated.length, ratedMonth: prev },
    top: teams.slice().sort((x, y) => y.wins - x.wins)[0] && teams.slice().sort((x, y) => y.wins - x.wins)[0].wins > 0
      ? teams.slice().sort((x, y) => y.wins - x.wins)[0].name : '',
    topFt: byFt.length ? byFt[0].name : '', checkin: ci,
    fundamental: oneLine(sb.fundamental, 60), buffalo: oneLine(sb.buffalo, 80), feed,
    me: { idkey: c.idkey, name: c.name, team: myTeam, needsTeam: !myTeam, isAdmin: c.isAdmin,
      commit: (thisMonth[c.idkey] || {}).text || '',
      /* The halfway check: due once the month is half gone, until answered. */
      pulse: { value: (thisMonth[c.idkey] || {}).pulse || '',
        due: !!((thisMonth[c.idkey] || {}).text) && !(thisMonth[c.idkey] || {}).pulse && pastHalf(withAsk(c.org, sb, now), now) },
      /* Last month's commitment and its rating, for the check-in. */
      last: (lastMonth[c.idkey] && lastMonth[c.idkey].text) ? { month: prev, text: lastMonth[c.idkey].text, rating: lastMonth[c.idkey].rating || '' } : null,
      /* Their commitment from last month, when it still needs its rating. */
      toRate: (lastMonth[c.idkey] && lastMonth[c.idkey].text && !lastMonth[c.idkey].rating) ? { month: prev, text: lastMonth[c.idkey].text } : null } };
  if (c.isAdmin) {
    const cl = obj(sb.call);
    out.call = (cl.token && !cl.closedAt && dayOf(cl.openedAt) === dayOf(now)) ? { token: cl.token, view: cl.view || '', set: cl.set || '', openedAt: cl.openedAt } : null;
    out.board = obj(sb.board).view ? { view: sb.board.view, at: sb.board.at || 0 } : null;
    out.unassigned = unassigned;
    out.hidden = sb.wins.filter(w => w && w.hidden).map(w => ({ id: w.id, text: w.text, name: w.name, team: w.team, at: w.at }));
  }
  return out;
}

/* The team a member's entry goes under: the one they are already on, else the
   one they chose just now (kept, so they are asked once). */
function settleTeam(c, sb, people, body) {
  const names = teamNames(c.org);
  const me = people.find(p => p.idkey === c.idkey) || { idkey: c.idkey, email: c.email };
  const have = teamOf(sb, names, me.idkey, me.email || c.email);
  if (have) return have;
  const pick = oneLine(body.team, 80);
  if (names.indexOf(pick) < 0) return '';
  sb.teams[c.idkey] = pick;
  return pick;
}

async function post(c, body, now) {
  const code = c.code, action = String(body.action || '');
  const people = await roster(code, now);
  const NEED_TEAM = reply(400, { error: 'Choose your organization first', code: 'need-team' });
  const NOT_OPEN = reply(403, { error: 'The monthly check-in has not opened yet', code: 'not-open' });

  if (action === 'win') {
    const f = winFields(body);
    if (!f.text) return reply(400, { error: 'Write your win in one line' });
    return (await change(code, sb => {
      const team = settleTeam(c, sb, people, body);
      if (!team) return NEED_TEAM;
      const today = dayOf(now);
      if (sb.wins.filter(w => w.idkey === c.idkey && dayOf(w.at) === today).length >= WINS_PER_DAY)
        return reply(429, { error: 'That is plenty of wins for one day. Log more tomorrow.' });
      sb.wins.push(Object.assign({ id: now.toString(36) + Math.random().toString(36).slice(2, 8), idkey: c.idkey,
        name: c.name, team, at: now, source: 'app' }, f));
    })) || reply(200, { ok: true });
  }
  if (action === 'win-edit' || action === 'win-delete') {
    const id = String(body.id || '');
    const f = action === 'win-edit' ? winFields(body) : null;
    if (f && !f.text) return reply(400, { error: 'Write your win in one line' });
    return (await change(code, sb => {
      const i = sb.wins.findIndex(w => w && w.id === id);
      if (i < 0) return reply(404, { error: 'That win is no longer there' });
      const w = sb.wins[i];
      if (w.idkey !== c.idkey) return reply(403, { error: 'You can only change your own wins' });
      if (now - w.at >= EDIT_MS) return reply(403, { error: 'Wins can be changed for 24 hours' });
      if (f) Object.assign(w, f, { editedAt: now }); else sb.wins.splice(i, 1);
    })) || reply(200, { ok: true });
  }
  /* Celebrate a win (new design only): one per person per win, tapped again
     to take it back. Not your own. */
  if (action === 'cheer') {
    if (!(c.org && c.org.sbDesign2)) return reply(404, { error: 'Not available', code: 'off' });
    const id = String(body.id || '');
    let toTell = null;
    return (await change(code, sb => {
      const w = sb.wins.find(x => x && x.id === id && !x.hidden);
      if (!w) return reply(404, { error: 'That win is no longer on the board' });
      if (w.idkey === c.idkey) return reply(400, { error: 'You cannot celebrate your own win', code: 'own' });
      const list = arr(w.cheers), i = list.indexOf(c.idkey);
      if (i >= 0) list.splice(i, 1); else list.push(c.idkey);
      w.cheers = list;
      /* Tell the person whose win it is, once per person who celebrates it:
         taking a celebration back and giving it again sends nothing new. */
      const told = arr(w.cheerTold);
      if (i < 0 && told.indexOf(c.idkey) < 0 && w.idkey) { told.push(c.idkey); w.cheerTold = told; toTell = { idkey: w.idkey, text: w.text || '' }; }
    })) || (await tellCheer(code, c, toTell), reply(200, { ok: true }));
  }

  if (action === 'commit') {
    const text = oneLine(body.text, COMMIT_MAX);
    if (!text) return reply(400, { error: 'Write your commitment' });
    const month = monthOf(now), ci = checkin(c.org, now);
    if (ci.state === 'before') return NOT_OPEN;
    return (await change(code, sb => {
      const team = settleTeam(c, sb, people, body);
      if (!team) return NEED_TEAM;
      const m = sb.commits[month] = obj(sb.commits[month]);
      const had = m[c.idkey] && m[c.idkey].text;
      /* Once it is in, it is in: nobody changes their own commitment, not
         even on the day of the call. */
      if (had) return reply(409, { error: 'Your commitment for this month is already set. It can\u2019t be changed.', code: 'set' });
      m[c.idkey] = { text, at: now, name: c.name, team, rating: '' };
    })) || reply(200, { ok: true });
  }

  if (action === 'pulse') {
    const value = String(body.value || ''), month = monthOf(now);
    if (PULSE.indexOf(value) < 0) return reply(400, { error: 'Choose on track or behind' });
    return (await change(code, sb => {
      if (!pastHalf(withAsk(c.org, sb, now), now)) return reply(403, { error: 'The halfway check has not opened yet', code: 'not-yet' });
      const e = obj(sb.commits[month])[c.idkey];
      if (!e || !e.text) return reply(404, { error: 'You have no commitment this month' });
      e.pulse = value; e.pulseAt = now;
    })) || reply(200, { ok: true });
  }

  if (action === 'rate') {
    const rating = String(body.rating || ''), note = oneLine(body.note, 160);
    if (RATINGS.indexOf(rating) < 0) return reply(400, { error: 'Choose done, partly done or missed' });
    const prev = monthsBack(now, 2)[0], ci = checkin(c.org, now);
    if (ci.state === 'before') return NOT_OPEN;
    return (await change(code, sb => {
      const e = obj(sb.commits[prev])[c.idkey];
      if (!e || !e.text) return reply(404, { error: 'You have no commitment from last month to rate' });
      if (e.rating && ci.state !== 'open') return reply(409, { error: 'You have already rated last month', code: 'rated' });
      e.rating = rating; e.ratingNote = note; e.ratedAt = now;
    })) || reply(200, { ok: true });
  }

  if (!c.isAdmin) return reply(403, { error: 'Admins only' });
  /* Send a step to everyone now: 'rate' (score last month) or 'commit' (set
     this month's commitment). It is recorded on the board, every open app is
     told to look (a touch on the program's record, which they all watch), and
     each person who still owes that step gets a phone notification. */
  if (action === 'ask') {
    const what = String(body.what || '');
    if (what !== 'rate' && what !== 'commit') return reply(400, { error: 'Choose what to send' });
    if (!c.org.checkinOn) return reply(400, { error: 'Turn on the monthly check-in for this organization first', code: 'off' });
    /* The new design sends nothing to anyone's screen or phone. */
    if (c.org.sbDesign2) return reply(400, { error: 'The new Scoreboard design does not send pop-ups. Share the call link instead.', code: 'no-popups' });
    const month = monthOf(now), prev = monthsBack(now, 2)[0];
    let owing = [];
    await change(code, sb => {
      const a = sb.asks[month] = obj(sb.asks[month]); a[what] = now; a[what + 'By'] = c.email;
      const lm = obj(sb.commits[prev]), tm = obj(sb.commits[month]);
      owing = what === 'rate'
        ? Object.keys(lm).filter(k => lm[k] && lm[k].text && !lm[k].rating).map(k => ({ idkey: k, text: lm[k].text }))
        : people.filter(p => !(tm[p.idkey] && tm[p.idkey].text)).map(p => ({ idkey: p.idkey, text: '' }));
    });
    try {
      const ref = db().collection(COLL).doc('org:' + code);
      await db().runTransaction(async tx => {
        const o = parseVal(await tx.get(ref)); if (!o) return;
        o.sbPing = now; tx.set(ref, { value: JSON.stringify(o) });
      });
    } catch (e) { console.error('scoreboard ask ping failed', code, e && e.message); }
    let pushed = 0;
    if (owing.length && body.push !== false) {
      try {
        const M = require('../lib/momentum');
        const link = M.siteUrl() + '/?go=' + encodeURIComponent('call:' + code);
        pushed = await M.pushEach(owing.map(o => what === 'rate'
          ? { idkey: o.idkey, title: 'How did last month go?', body: '\u201c' + o.text + '\u201d Tap to score it: done, partly done or missed.', link, go: 'call:' + code, tag: 'jj-ask' }
          : { idkey: o.idkey, title: 'Set your commitment for this month', body: 'Tap to add the one thing you will do this month.', link, go: 'call:' + code, tag: 'jj-ask' }));
      } catch (e) { console.error('scoreboard ask push failed', code, e && e.message); }
    }
    c.sent = { what, owing: owing.length, pushed };
    return reply(200, { ok: true });
  }
  /* The public call link: a long random key an admin makes for today's call.
     With it, and nothing else, anyone who types a member's full name can see
     that member's commitment from last month and score it. It stops
     working at the end of the day, or when an admin turns it off. */
  if (action === 'call-link') {
    const off = body.off === true;
    return (await change(code, sb => {
      const cur = obj(sb.call);
      if (off) { if (cur.token) sb.call = Object.assign(cur, { closedAt: now }); return; }
      const key = () => require('crypto').randomBytes(18).toString('base64url');
      if (cur.token && !cur.closedAt && dayOf(cur.openedAt) === dayOf(now)) {            // today's is still good
        if (!cur.set) { cur.set = key(); sb.call = cur; return; }                        // made before there was a commitments link
        return;
      }
      /* Three keys: one for the page where people score last month, one for
         the page where they set this month's commitment, and one for the
         results page shown on the call. None opens another. */
      sb.call = { token: key(), view: key(), set: key(), openedAt: now, by: c.email };
    })) || reply(200, { ok: true });
  }
  /* The standing results link: one key per program for the results sheet,
     the same on every call. { off: true } turns it off; { renew: true }
     makes a new one (the old link stops working). */
  if (action === 'board-link') {
    return (await change(code, sb => {
      const cur = obj(sb.board);
      if (body.off === true) { delete sb.board; return; }
      if (cur.view && body.renew !== true) return;
      sb.board = { view: require('crypto').randomBytes(18).toString('base64url'), at: now, by: c.email };
    })) || reply(200, { ok: true });
  }
  if (action === 'rate-fix') {
    const idkey = String(body.idkey || ''), rating = String(body.rating || ''), prev = monthsBack(now, 2)[0];
    if (rating && RATINGS.indexOf(rating) < 0) return reply(400, { error: 'Choose done, partly done or missed' });
    return (await change(code, sb => {
      const e = obj(sb.commits[prev])[idkey];
      if (!e || !e.text) return reply(404, { error: 'No commitment from last month for that leader' });
      if (rating) { e.rating = rating; e.ratedAt = now; } else { e.rating = ''; delete e.ratedAt; delete e.ratingNote; }
      e.fixedBy = c.email; e.fixedAt = now;
    })) || reply(200, { ok: true });
  }
  if (action === 'hide') {
    const id = String(body.id || '');
    return (await change(code, sb => {
      const w = sb.wins.find(x => x && x.id === id);
      if (!w) return reply(404, { error: 'That win is no longer there' });
      if (body.hidden === false) delete w.hidden; else w.hidden = true;
    })) || reply(200, { ok: true });
  }
  if (action === 'commit-fix') {
    /* month:'last' puts it on last month instead, so a leader who joined
       the Scoreboard this month has something to rate at their first call. */
    const idkey = String(body.idkey || ''), text = oneLine(body.text, COMMIT_MAX);
    const month = body.month === 'last' ? monthsBack(now, 2)[0] : monthOf(now);
    const who = people.find(p => p.idkey === idkey);
    if (!who) return reply(404, { error: 'No such leader in this program' });
    return (await change(code, sb => {
      const m = sb.commits[month] = obj(sb.commits[month]);
      if (!text) { delete m[idkey]; return; }
      m[idkey] = Object.assign({ at: now, name: who.name, rating: '' }, obj(m[idkey]), { text, fixedBy: c.email, fixedAt: now });
    })) || reply(200, { ok: true });
  }
  /* What leaders typed in the Zoom chat, read in the app and sent here by an
     admin: a rating for last month and/or a commitment for this month, per
     leader. It only fills gaps: anything a leader already entered themselves
     is left alone. */
  if (action === 'import') {
    const month = monthOf(now), prev = monthsBack(now, 2)[0], names = teamNames(c.org);
    const list = arr(body.entries).slice(0, 300);
    const done = { ratings: 0, commits: 0, kept: 0, noLast: 0, unknown: 0 };
    const refused = await change(code, sb => {
      done.ratings = done.commits = done.kept = done.noLast = done.unknown = 0;
      list.forEach(en => {
        const who = people.find(p => p.idkey === String((en && en.idkey) || ''));
        if (!who) { done.unknown++; return; }
        const rating = String(en.rating || ''), text = oneLine(en.commit, COMMIT_MAX);
        if (RATINGS.indexOf(rating) >= 0) {
          const e = obj(sb.commits[prev])[who.idkey];
          if (!e || !e.text) done.noLast++;
          else if (e.rating) done.kept++;
          else { e.rating = rating; e.ratedAt = now; e.source = 'zoom'; e.enteredBy = c.email; done.ratings++; }
        }
        if (text) {
          const m = sb.commits[month] = obj(sb.commits[month]);
          if (m[who.idkey] && m[who.idkey].text) done.kept++;
          else { m[who.idkey] = { text, at: now, name: who.name, team: teamOf(sb, names, who.idkey, who.email), rating: '', source: 'zoom', enteredBy: c.email }; done.commits++; }
        }
      });
    });
    if (refused) return refused;
    c.imported = done;
    return reply(200, { ok: true });
  }
  if (action === 'settings') {
    const names = teamNames(c.org);
    return (await change(code, sb => {
      if (typeof body.fundamental === 'string') sb.fundamental = oneLine(body.fundamental, 60);
      if (typeof body.buffalo === 'string') sb.buffalo = oneLine(body.buffalo, 80);
      Object.keys(obj(body.goals)).forEach(n => {
        if (names.indexOf(n) < 0) return;
        const g = oneLine(body.goals[n], 200); if (g) sb.goals[n] = g; else delete sb.goals[n];
      });
      Object.keys(obj(body.teams)).forEach(k => {
        if (!people.some(p => p.idkey === k)) return;
        const t = oneLine(body.teams[k], 80);
        if (!t) delete sb.teams[k]; else if (names.indexOf(t) >= 0) sb.teams[k] = t;
      });
    })) || reply(200, { ok: true });
  }
  return reply(400, { error: 'Unknown action' });
}

/* ---- the public call page (no sign-in) ----
   GET  ?code=&t=&name=           that one person's commitment from last month
   POST { code, t, who, name, action:'rate', rating }    score it
   `who` is a per-link id for a person (never their email); `name` is what
   they typed and must be that person's name. An entry is taken once: it
   never replaces what is already there. */
const nameKey = s => String(s || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, ' ').trim();
const pidOf = (token, idkey) => require('crypto').createHash('sha256').update(token + ':' + idkey).digest('hex').slice(0, 16);
const hits = {};
async function publicCall(event, now, body) {
  const q = body || event.queryStringParameters || {};
  const viewing = !body && !!q.v;
  const code = cleanCode(q.code), t = String(viewing ? q.v : (q.t || ''));
  const ip = String((event.headers || {})['x-nf-client-connection-ip'] || (event.headers || {})['client-ip'] || 'x');
  const h = hits[ip] = (hits[ip] || []).filter(x => now - x < 60000); h.push(now);
  if (h.length > 90) return reply(429, { error: 'Too many requests. Wait a minute.' });
  const gone = reply(404, { error: 'This link is not active. Ask for today\u2019s link.', code: 'no-link' });
  if (!code || t.length < 16) return gone;
  const org = parseVal(await db().collection(COLL).doc('org:' + code).get());
  if (!org || !org.scoreboardEnabled || !(org.checkinOn || org.sbDesign2)) return gone;
  const sb0 = await readSb(code), cl = obj(sb0.call);
  const eq = k => { k = String(k || ''); return k.length >= 16 && k.length === t.length && require('crypto').timingSafeEqual(Buffer.from(k), Buffer.from(t)); };
  /* The scoring key scores last month; the commitments key sets this
     month's. Each does only its own job. */
  /* The standing results link (sb.board.view) shows the same read-only
     board as today's, and keeps working from call to call until an admin
     makes a new one or turns it off. */
  const standing = viewing && eq(obj(sb0.board).view);
  const mode = viewing ? (standing ? 'view' : (eq(cl.view) ? 'view' : '')) : (eq(cl.token) ? 'rate' : (eq(cl.set) ? 'set' : ''));
  const tok = mode === 'set' ? String(cl.set) : String((viewing ? cl.view : cl.token) || '');
  if (!mode) return gone;
  if (!standing && (cl.closedAt || dayOf(cl.openedAt) !== dayOf(now))) return gone;
  const people = await roster(code, now), names = teamNames(org);
  const month = monthOf(now), prev = monthsBack(now, 2)[0], prev2 = monthsBack(now, 3)[0];
  /* The results page: every organization with its goal, and each leader's
     commitment from last month with how it went. Read-only. */
  if (viewing) {
    const lm = obj(sb0.commits[prev]);
    const logos = {}; if (q.logos) arr(org.orgsList).forEach(o => { if (o && o.name && typeof o.logo === 'string' && o.logo && o.logo.length < 400000) logos[o.name] = o.logo; });
    const teams = names.map(n => ({ name: n, goal: oneLine(sb0.goals[n], 200), rows: [] }));
    /* Every month of this calendar year, plus any earlier month that has
       commitments, for the sheet's month tabs. Each leader gets one cell a
       month: { t: commitment, r: rating } (empty when there is none). */
    const yr = month.slice(0, 4), months = [];
    for (let i = 1; i <= 12; i++) months.push(yr + '-' + pad(i));
    Object.keys(obj(sb0.commits)).forEach(m => { if (/^\d{4}-\d{2}$/.test(m) && months.indexOf(m) < 0) months.push(m); });
    months.sort();
    const cellsOf = idkey => { const o = {}; months.forEach(m => { const e = obj(obj(sb0.commits[m])[idkey]);
      if (e.text) o[m] = { t: oneLine(e.text, 200), r: RATINGS.indexOf(e.rating) >= 0 ? e.rating : '' }; }); return o; };
    people.forEach(p => { const t = teams.find(x => x.name === teamOf(sb0, names, p.idkey, p.email)); if (!t || !p.name) return;
      t.rows.push({ name: p.name, last: (lm[p.idkey] && lm[p.idkey].text) || '', rating: (lm[p.idkey] && lm[p.idkey].rating) || '', cells: cellsOf(p.idkey) }); });
    teams.forEach(t => t.rows.sort((a, b) => a.name.localeCompare(b.name)));
    // Best completion rate first, so the board re-sorts live as scores come
    // in. A raw percentage would let a team of one leader who went 1-for-1
    // outrank a team of ten who went 9-for-10, so rank by a Wilson-score
    // lower bound instead -- a percentage weighted down for a small sample.
    const wilsonLB = (done, n) => { if (!n) return -1; const z = 1.959963985, phat = done / n;
      return (phat + z * z / (2 * n) - z * Math.sqrt((phat * (1 - phat) + z * z / (4 * n)) / n)) / (1 + z * z / n); };
    const rankOf = t => { const had = t.rows.filter(r => r.last); return wilsonLB(had.filter(r => r.rating === 'green').length, had.length); };
    teams.sort((a, b) => rankOf(b) - rankOf(a));
    return reply(200, Object.assign({ ok: true, view: true, standing, org: oneLine(org.name, 80), month, prev, months, teams, now }, q.logos ? { logos } : {}));
  }
  if (body) {
    const p = people.find(x => pidOf(tok, x.idkey) === String(body.who || ''));
    if (!p) return reply(404, { error: 'That name is not on this call' });
    if (!nameKey(body.name) || nameKey(body.name) !== nameKey(p.name)) return reply(403, { error: 'Type your first and last name as it is shown', code: 'name' });
    const action = String(body.action || '');
    const refused = await change(code, sb => {
      if (mode === 'set') {
        if (action !== 'commit') return reply(400, { error: 'This link only sets commitments' });
        const text = oneLine(body.text, COMMIT_MAX);
        if (!text) return reply(400, { error: 'Write your commitment' });
        const m = sb.commits[month] = obj(sb.commits[month]);
        /* Once it is in, it is in, as in the app. An admin can fix it. */
        if (m[p.idkey] && m[p.idkey].text) return reply(409, { error: 'Your commitment for this month is already set', code: 'set' });
        m[p.idkey] = { text, at: now, name: p.name, team: teamOf(sb, names, p.idkey, p.email) || '', rating: '', via: 'link' };
      } else if (action === 'rate') {
        const rating = String(body.rating || '');
        if (RATINGS.indexOf(rating) < 0) return reply(400, { error: 'Choose done, partly done or missed' });
        const e = obj(sb.commits[prev])[p.idkey];
        if (!e || !e.text) return reply(404, { error: 'There is no commitment from last month to score' });
        if (e.rating) return reply(409, { error: 'That one is already scored', code: 'rated' });
        e.rating = rating; e.ratedAt = now; e.ratedVia = 'link';
      } else if (action === 'late') {
        /* Winning back the month before last: it was Missed or Partly done,
           and they have finished it since. Once, and only on the next call. */
        const e = obj(sb.commits[prev2])[p.idkey];
        if (!e || !e.text || ['red', 'yellow'].indexOf(e.rating) < 0) return reply(404, { error: 'There is nothing to win back' });
        if (e.late) return reply(409, { error: 'That one is already won back', code: 'late' });
        e.late = true; e.lateAt = now;
      } else return reply(400, { error: 'Unknown action' });
    });
    if (refused) return refused;
  }
  /* The page gets one person at a time: the one whose name was typed in
     full. It never lists who is in the program. */
  const sb = body ? await readSb(code) : sb0;
  const lm = obj(sb.commits[prev]), tm = obj(sb.commits[month]), l2 = obj(sb.commits[prev2]);
  const want = nameKey(body ? body.name : q.name);
  const hit = want ? people.filter(p => nameKey(p.name) === want) : [];
  const p = hit.length === 1 ? hit[0] : null;
  const person = !p ? null : mode === 'set'
    ? { who: pidOf(tok, p.idkey), name: p.name, commit: (tm[p.idkey] && tm[p.idkey].text) || '' }
    : { who: pidOf(tok, p.idkey), name: p.name, last: (lm[p.idkey] && lm[p.idkey].text) || '', rating: (lm[p.idkey] && lm[p.idkey].rating) || '',
        /* The month before last, when it can still be won back (or just was). */
        back: (l2[p.idkey] && l2[p.idkey].text && ['red', 'yellow'].indexOf(l2[p.idkey].rating) >= 0) ? { text: l2[p.idkey].text, rating: l2[p.idkey].rating, late: !!l2[p.idkey].late } : null };
  return reply(200, { ok: true, mode, org: oneLine(org.name, 80), month, prev, prev2, asked: !!want, person, now });
}

exports.handler = withCors('GET, POST, OPTIONS', 'Content-Type, Authorization', async function (event) {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: HDR, body: '' };
  const missing = missingEnv();
  if (missing.length) return reply(500, { error: 'Server is not configured (' + missing.join(', ') + ')' });
  let now = Date.now();
  try {
    /* A test clock, on the Dev site only: asOf=<time> answers as if it were
       then, so a call day can be rehearsed. The live site ignores it. */
    if (process.env.FIREBASE_PROJECT_ID === DEV_PROJECT) {
      let asOf = Number((event.queryStringParameters || {}).asOf) || 0;
      if (!asOf && event.httpMethod === 'POST') { try { asOf = Number((JSON.parse(event.body || '{}') || {}).asOf) || 0; } catch (e) {} }
      if (asOf > 0) now = asOf;
    }
    if (event.httpMethod === 'GET') {
      if ((event.queryStringParameters || {}).t || (event.queryStringParameters || {}).v) return await publicCall(event, now, null);
      const code = cleanCode((event.queryStringParameters || {}).code);
      const c = await caller(event, code); if (c.refuse) return c.refuse;
      c.code = code; c.org = Object.assign({}, c.org, { _sessionAt: await sessionAt(code, now, c.group) });
      const [sb, people] = await Promise.all([readSb(code), roster(code, now)]);
      /* Faces are asked for on their own, and rarely, so the board the app
         re-reads every few seconds stays small. */
      if ((event.queryStringParameters || {}).faces) {
        const faces = {}, by = {}; people.forEach(p => { if (p.face) by[p.idkey] = p.face; });
        board(c, sb, people, now).feed.forEach(w => { if (w.who && by[w.who]) faces[w.who] = by[w.who]; });
        return reply(200, { ok: true, code, faces });
      }
      return reply(200, board(c, sb, people, now));
    }
    if (event.httpMethod === 'POST') {
      let body = {};
      try { body = JSON.parse(event.body || '{}') || {}; } catch (e) { return reply(400, { error: 'Bad request' }); }
      if (body.t) return await publicCall(event, now, body);
      const code = cleanCode(body.code);
      const c = await caller(event, code); if (c.refuse) return c.refuse;
      c.code = code; c.org = Object.assign({}, c.org, { _sessionAt: await sessionAt(code, now, c.group) });
      const r = await post(c, body, now);
      if (r.statusCode !== 200) return r;
      // Answer with the fresh board so the screen updates in one round trip.
      const [sb, people] = await Promise.all([readSb(code), roster(code, now)]);
      return reply(200, Object.assign(board(c, sb, people, now), c.imported ? { imported: c.imported } : {}, c.sent ? { sent: c.sent } : {}));
    }
    return reply(405, { error: 'GET or POST only' });
  } catch (e) {
    console.error('scoreboard failed', e && e.message);
    return reply(502, { error: 'The scoreboard could not be reached. Try again.' });
  }
});

/* The halfway nudge, run on a schedule: one notification to each leader who
   has a commitment this month and has not said how it is going. Each leader
   is nudged once, from 9am Central on their own halfway day (it follows
   their group's session) and for three days after, so a program switched on
   late in the month is not nudged at the end of it. Returns what it did. */
exports.nudge = async function (now, pushEach, siteUrl) {
  const out = { programs: 0, people: 0, pushed: 0 };
  const hour = Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', hour: 'numeric', hour12: false }).format(new Date(now))) % 24;
  if (hour < 9 || hour > 18) return out;
  const orgs = (await prefix('org:')).map(d => { const o = parseVal(d); return o && Object.assign({}, o, { code: o.code || d.id.slice(4) }); })
    .filter(o => o && o.code && o.scoreboardEnabled && o.checkinOn && !o.sbDesign2);
  const day = centralParts(now).d;
  for (const o of orgs) {
    const code = String(o.code), month = monthOf(now);
    const people = await roster(code, now);
    const sentAt = asksOf(await readSb(code), now).commit;
    const due = {};
    for (const p of people) {
      const target = halfDay(Object.assign({}, o, { _sessionAt: await sessionAt(code, now, p.group), _askAt: sentAt }), now);
      if (day >= target && day <= target + 3) due[p.idkey] = true;
    }
    if (!Object.keys(due).length) continue;
    let todo = [];
    await change(code, sb => {
      const m = obj(sb.commits[month]);
      todo = Object.keys(m).filter(k => due[k] && m[k] && m[k].text && !m[k].pulse && !m[k].nudgedAt).map(k => ({ idkey: k, text: m[k].text }));
      if (!todo.length) return reply(409, {});
      todo.forEach(t => { m[t.idkey].nudgedAt = now; });
    });
    if (!todo.length) continue;
    out.programs++; out.people += todo.length;
    const link = siteUrl() + '/?go=' + encodeURIComponent('sb:' + code);
    try {
      out.pushed += await pushEach(todo.map(t => ({ idkey: t.idkey, title: 'How is your commitment going?',
        body: '\u201c' + t.text + '\u201d Tap to say on track or behind.', link, go: 'sb:' + code, tag: 'jj-pulse' })));
    } catch (e) { console.error('scoreboard nudge push failed', code, e && e.message); }
  }
  return out;
};

exports._setCheerPush = f => { cheerPush = f; };
exports._test = { checkin, halfDay, sessionCache, teamFromEmail, teamNames, monthOf, quarterOf, monthsBack, dayOf, numOf, board, shape, rosterCache };
