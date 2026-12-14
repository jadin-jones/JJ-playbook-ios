/* Who the fundamental-release emails went to, for one organization.
 *
 * GET /api/release-email-log?code=CODE   Authorization: Bearer <Firebase ID token of an admin>
 * Returns { logs: { fundId: { fundName, at, updated, sent: [{email,name,t}],
 *   failed: [{email,name,t,why}], skipped: [{name,why}] } } }
 * as written by netlify/functions/release-email.js (rellog:CODE:FUND).
 *
 * Admins only (netlify/lib/admins.js, verified email, never through
 * Microsoft). Read-only.
 *
 * Env: FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL, FIREBASE_PRIVATE_KEY.
 */
const { admin, auth, db, missingEnv, tokenFailure } = require('../lib/firebase-admin');
const { isMicrosoft } = require('../lib/ms-verify');
const { withCors } = require('../lib/http');
const { ADMINS } = require('../lib/admins');

const COLL = 'jj_playbook';
const HDR = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
const reply = (statusCode, body) => ({ statusCode, headers: HDR, body: JSON.stringify(body) });
const list = o => Object.keys(o || {}).sort().map(email => Object.assign({ email }, o[email]));

exports.handler = withCors('GET, OPTIONS', 'Content-Type, Authorization', async function (event) {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: HDR, body: '' };
  if (event.httpMethod !== 'GET') return reply(405, { error: 'GET only' });
  const missing = missingEnv();
  if (missing.length) return reply(500, { error: 'Server is not configured (' + missing.join(', ') + ')' });

  const h = event.headers || {};
  const m = /^Bearer\s+(.+)$/i.exec(h.authorization || h.Authorization || '');
  if (!m) return reply(401, { error: 'Sign in first' });
  let tok;
  try { tok = await auth().verifyIdToken(m[1], true); }
  catch (e) { const f = tokenFailure(e); return reply(f.status, { error: f.error, code: f.code }); }
  const me = String(tok.email || '').trim().toLowerCase();
  if (tok.email_verified !== true || ADMINS.indexOf(me) < 0 || isMicrosoft(tok)) return reply(403, { error: 'Admins only' });

  const code = String((event.queryStringParameters || {}).code || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12);
  if (!code) return reply(400, { error: 'Which organization?' });
  const FP = admin.firestore.FieldPath.documentId();
  const p = 'rellog:' + code + ':';
  let docs;
  try { docs = (await db().collection(COLL).where(FP, '>=', p).where(FP, '<', p + '').get()).docs; }
  catch (e) { console.error('release-email-log read failed', e.message); return reply(502, { error: 'Could not read the log' }); }
  const logs = {};
  docs.forEach(d => {
    let v = null;
    try { v = JSON.parse((d.data() || {}).value || 'null'); } catch (e) { v = null; }
    if (!v || !v.fundId) return;
    logs[v.fundId] = { fundName: v.fundName, at: v.at, updated: v.updated,
      sent: list(v.sent), failed: list(v.failed), skipped: Array.isArray(v.skipped) ? v.skipped : [] };
  });
  return reply(200, { logs });
});
