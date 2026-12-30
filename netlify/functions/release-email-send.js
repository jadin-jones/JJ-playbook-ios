/* Sends one fundamental's release email to an organization right now.
 *
 * POST /api/release-email-send   Authorization: Bearer <Firebase ID token of an admin>
 *   { code, fundId }
 * Returns { ok, fundName, sent, failed, already, noEmail, outOfTime }.
 *
 * For the case where a release date was set after its 7:00am hour had passed,
 * so the schedule (release-email.js) mailed nobody. Only people who have not
 * had that email are mailed (relmail:CODE:FUND:IDKEY), so pressing it twice, or
 * after part of the schedule already ran, never sends anyone a second copy.
 * It refuses a fundamental that has not opened for the organization yet.
 *
 * Admins only (netlify/lib/admins.js, verified email, never through
 * Microsoft). Runs only against the live Firebase project unless
 * RELEASE_EMAIL_ON=1; RELEASE_EMAIL_OFF=1 switches it off, as for the schedule.
 *
 * Env: FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL, FIREBASE_PRIVATE_KEY,
 * SMTP_USER, SMTP_PASS.
 */
const { auth, missingEnv, tokenFailure } = require('../lib/firebase-admin');
const { missingMailEnv } = require('../lib/mailer');
const { isMicrosoft } = require('../lib/ms-verify');
const { withCors } = require('../lib/http');
const { ADMINS } = require('../lib/admins');
const { sendNow } = require('./release-email');

const LIVE_PROJECT = 'test-6b2ab';
const HDR = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
const reply = (statusCode, body) => ({ statusCode, headers: HDR, body: JSON.stringify(body) });
const env = k => String(process.env[k] || '').trim();

exports.handler = withCors('POST, OPTIONS', 'Content-Type, Authorization', async function (event) {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: HDR, body: '' };
  if (event.httpMethod !== 'POST') return reply(405, { error: 'POST only' });
  const missing = missingEnv().concat(missingMailEnv());
  if (missing.length) return reply(500, { error: 'Server is not configured (' + missing.join(', ') + ')' });
  if (env('RELEASE_EMAIL_OFF') === '1') return reply(409, { error: 'Release emails are switched off' });
  if (env('FIREBASE_PROJECT_ID').replace(/["']/g, '') !== LIVE_PROJECT && env('RELEASE_EMAIL_ON') !== '1')
    return reply(409, { error: 'This is not the live project, so nothing was sent' });

  const h = event.headers || {};
  const m = /^Bearer\s+(.+)$/i.exec(h.authorization || h.Authorization || '');
  if (!m) return reply(401, { error: 'Sign in first' });
  let tok;
  try { tok = await auth().verifyIdToken(m[1], true); }
  catch (e) { const f = tokenFailure(e); return reply(f.status, { error: f.error, code: f.code }); }
  const me = String(tok.email || '').trim().toLowerCase();
  if (tok.email_verified !== true || ADMINS.indexOf(me) < 0 || isMicrosoft(tok)) return reply(403, { error: 'Admins only' });

  let body = {};
  try { body = JSON.parse(event.body || '{}') || {}; } catch (e) { body = {}; }
  const code = String(body.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12);
  const fundId = String(body.fundId || '').replace(/[^a-z0-9_-]/gi, '').slice(0, 40);
  if (!code || !fundId) return reply(400, { error: 'Which organization and fundamental?' });
  try {
    const out = await sendNow(code, fundId);
    if (out.error) return reply(out.status || 400, { error: out.error });
    console.log('release-email-send', me, code, fundId, JSON.stringify(out));
    return reply(200, out);
  } catch (e) {
    console.error('release-email-send failed', e && e.message);
    return reply(502, { error: 'Could not send the email' });
  }
});
