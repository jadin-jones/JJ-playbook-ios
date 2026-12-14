/* Sends the fundamental-release email (netlify/functions/release-email.js) to
 * the admin who asks for it, and to nobody else, so its delivery and look can
 * be checked without waiting for a real release or its 12-hour hold.
 *
 * POST /api/release-email-test   Authorization: Bearer <Firebase ID token of an admin>
 *   { orgName?, fundName?, fundId?, code? }   all optional; a sample is used otherwise.
 *   With fundId (and the program's code) the button opens that fundamental.
 * Returns { ok, to }.
 *
 * Admins only (netlify/lib/admins.js, verified email, never through
 * Microsoft). The recipient is always the caller's own address from the
 * verified token; nothing in the body can change it. It writes nothing.
 *
 * Env: FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL, FIREBASE_PRIVATE_KEY,
 * SMTP_USER, SMTP_PASS.
 */
const { auth, missingEnv, tokenFailure } = require('../lib/firebase-admin');
const { sendMail, missingMailEnv } = require('../lib/mailer');
const { isMicrosoft } = require('../lib/ms-verify');
const { withCors } = require('../lib/http');
const { ADMINS } = require('../lib/admins');
const { render } = require('./release-email')._test;

const HDR = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
const reply = (statusCode, body) => ({ statusCode, headers: HDR, body: JSON.stringify(body) });
const short = (s, d) => (String(s || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 80) || d);

exports.handler = withCors('POST, OPTIONS', 'Content-Type, Authorization', async function (event) {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: HDR, body: '' };
  if (event.httpMethod !== 'POST') return reply(405, { error: 'POST only' });
  const missing = missingEnv().concat(missingMailEnv());
  if (missing.length) return reply(500, { error: 'Server is not configured (' + missing.join(', ') + ')' });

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
  const fundId = String(body.fundId || '').replace(/[^a-z0-9_-]/gi, '').slice(0, 40);
  const code = String(body.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12);
  const site = (String(process.env.RELEASE_EMAIL_SITE || '').trim() || 'https://playbook.jadin-jones.com').replace(/\/+$/, '');
  const mail = render({
    orgName: short(body.orgName, 'Championship Teams Community'),
    fundName: short(body.fundName, 'The Twin Thieves'),
    link: fundId ? site + '/?go=' + encodeURIComponent(code ? 'rel:' + code + ':' + fundId : 'fund:' + fundId) : site + '/',
    site
  });
  try {
    await sendMail({
      to: me, subject: '[Test] ' + mail.subject, text: mail.text, html: mail.html,
      replyTo: String(process.env.RELEASE_EMAIL_REPLY_TO || '').trim() || 'charlie@jadin-jones.com',
      fromName: 'Jadin | Jones Team'
    });
  } catch (e) {
    console.error('release-email-test send failed', e.message);
    return reply(502, { error: 'The email could not be sent' });
  }
  return reply(200, { ok: true, to: me });
});
