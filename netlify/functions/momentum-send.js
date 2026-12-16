/* Sends each Momentum message when its time comes: an email to everyone in
 * the program and a phone notification to everyone with notifications on.
 * Runs every 10 minutes (netlify.toml).
 *
 * A message goes out once, in the six hours after its time; one that was due
 * longer ago than that (the site was down, or Momentum was off) is marked
 * missed and left for an admin to send from the Studio, never mailed late by
 * surprise. Who it reached is kept on the message, so a run cut short
 * carries on next time and nobody is mailed twice.
 *
 * Only the live site sends. Dev does not mail a list of real people by
 * itself: use "Send me a test" or "Send now" in the Studio there, or set
 * MOMENTUM_ON=1. MOMENTUM_OFF=1 stops it anywhere.
 */
const { missingEnv } = require('../lib/firebase-admin');
const { missingMailEnv } = require('../lib/mailer');
const M = require('../lib/momentum');

const LIVE_PROJECT = 'test-6b2ab';
const WINDOW = 6 * 3600 * 1000, BUDGET_MS = 20000;

async function run(now) {
  const started = Date.now();
  const stats = { programs: 0, messages: 0, sent: 0, failed: 0, pushed: 0, missed: 0, outOfTime: false };
  const orgs = (await M.prefix('org:')).map(M.parseVal).filter(o => o && o.code && o.momentumEnabled);
  for (const org of orgs) {
    const code = String(org.code);
    const due = (await M.list(code)).filter(m => !m.sentAt && m.at <= now).sort((a, b) => a.at - b.at);
    if (!due.length) continue;
    stats.programs++;
    let people = null;
    for (const m of due) {
      if (now - m.at > WINDOW && !m.sending) {
        if (!m.missed) { m.missed = true; await M.save(code, m); stats.missed++; }
        continue;
      }
      if (Date.now() - started > BUDGET_MS) { stats.outOfTime = true; break; }
      stats.messages++;
      if (!people) people = await M.audience(code);
      if (!m.sending) { m.sending = now; await M.save(code, m); }
      const s = await M.mailTo(code, org, m, people, { budgetMs: BUDGET_MS - (Date.now() - started) });
      stats.sent += s.sent; stats.failed += s.failed;
      if (s.outOfTime) { stats.outOfTime = true; await M.save(code, m); break; }
      try { m.pushed = await M.pushTo(code, people.map(p => p.idkey), m); stats.pushed += m.pushed; }
      catch (e) { console.error('momentum push failed', code, e && e.message); }
      m.sentAt = Date.now(); delete m.sending;
      await M.save(code, m);
    }
    if (stats.outOfTime) break;
  }
  return stats;
}

exports.handler = async function () {
  if (M.env('MOMENTUM_OFF') === '1') return { statusCode: 200, body: 'off' };
  if (M.env('FIREBASE_PROJECT_ID') !== LIVE_PROJECT && M.env('MOMENTUM_ON') !== '1')
    return { statusCode: 200, body: 'not the live project' };
  const missing = missingEnv().concat(missingMailEnv());
  if (missing.length) { console.error('momentum-send: missing env ' + missing.join(', ')); return { statusCode: 500, body: 'not configured' }; }
  try {
    const stats = await run(Date.now());
    if (stats.messages || stats.missed) console.log('momentum-send', JSON.stringify(stats));
    return { statusCode: 200, body: JSON.stringify(stats) };
  } catch (e) {
    console.error('momentum-send failed', e && e.message);
    return { statusCode: 500, body: 'failed' };
  }
};
exports._test = { run, WINDOW };
