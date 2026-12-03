/* A leader's Completed Files (the Completed Items feature): what they submitted, read from HubSpot.
 *
 * POST /api/completed-items   Authorization: Bearer <Firebase ID token>
 *   {}  (nothing in the body is used)
 *
 * The email is the verified token's, never the body's, so a leader sees only
 * their own submissions. The caller must have a verified email, a Microsoft
 * sign-in a confirmed mailbox (as /api/join: Microsoft's own "verified" is
 * not trusted), and be a Playbook member (members/{email}.orgs not empty) or
 * an admin. 60 calls an hour per account.
 *
 * It reads one HubSpot contact by email and answers
 *   { ok, items:[{ key, title, kind:'qa'|'result', fields:[{ label, value }],
 *                  summary?, updatedAt }] }
 * with four possible items: Intake form, Be the Buffalo Challenge,
 * Playbook Assessment and 2027 Goals & Commitments. Empty fields are left out, and an item with none is
 * left out. updatedAt (ms, or null) is the newest change among the item's
 * shown fields, from HubSpot's property history; items come newest first. No contact in HubSpot → { ok, items:[] }. Read-only: nothing is
 * written anywhere (apart from the rate limit's own count).
 *
 * Env: FIREBASE_*, HUBSPOT_TOKEN.
 */
const { missingEnv } = require('../lib/firebase-admin');
const { withCors } = require('../lib/http');
const { allow, HOUR } = require('../lib/rate-limit');
const { getContactWithHistory, missingHubspotEnv } = require('../lib/hubspot');
const { verifiedMember, reply } = require('../lib/member-auth');
const { questionFor } = require('../lib/form-questions');

const ITEMS = [
  { key: 'intake', title: 'Intake form', kind: 'qa', fields: [
    ['ctc_responsibilities', 'In simple terms, what are you responsible for in your role?'],
    ['ctc_time_in_role', 'How long have you been in your current role?'],
    ['ctc_direct_reports', 'How many people report directly to you?'],
    ['ctc_strengths', 'What are your greatest strengths as a leader?'],
    ['ctc_improve', 'Where can you improve the most as a leader?'],
    ['ctc_12mo_result', 'What is your top goal for you as a leader in the next 12 months?'],
    ['ctc_obstacle', "What is the toughest challenge you think you'll have to overcome to achieve that goal?"],
    ['ctc_personal_win', 'What is one personal win that you are proud of within the last six months?'],
    ['ctc_professional_win', 'What is one professional win that you are proud of within the last six months?'],
    ['ctc_attendance', 'Will you attend in person or virtually?']] },
  { key: 'buffalo', title: 'Be the Buffalo Challenge', kind: 'qa', fields: [
    ['buffalo_challenge_example', questionFor('buffalo_challenge_example')]] },
  { key: 'assessment', title: 'Playbook Assessment', kind: 'result', fields: [
    ['playbook_assessment_total', 'Total score'],
    ['playbook_assessment_type', 'Leader type'],
    ['playbook_assessment_focus', 'Focus area'],
    ['playbook_assessment_scores', 'Scores']] },
  { key: 'goals2027', title: '2027 Goals & Commitments', kind: 'qa', fields: [
    ['team_goal_2027', '2027 Team Goal'],
    ['n2027_commitment', '2027 Commitment']] }
];
const PROPS = ITEMS.reduce((a, it) => a.concat(it.fields.map(f => f[0])), []);

const text = v => (v == null ? '' : String(v)).trim();
/* The assessment's scores may be JSON ({"Energy":8,...} or [{name,score}])
   or plain text; JSON becomes "Name: value" lines, anything else is kept. */
function scoresText(v) {
  const s = text(v); if (!s) return '';
  try {
    const j = JSON.parse(s);
    if (Array.isArray(j)) return j.map(x => x && typeof x === 'object' ? text(x.name || x.label || x.key) + ': ' + text(x.score != null ? x.score : x.value) : text(x)).filter(Boolean).join('\n');
    if (j && typeof j === 'object') return Object.keys(j).map(k => k + ': ' + text(j[k])).join('\n');
  } catch (e) {}
  return s;
}

/* The newest timestamp in one property's history (0 if none). */
const lastChange = (history, k) => (Array.isArray(history && history[k]) ? history[k] : [])
  .reduce((m, x) => { const t = Date.parse(x && x.timestamp); return t > m ? t : m; }, 0);

function group(props, history) {
  return ITEMS.map(it => {
    const shown = it.fields.map(([k, label]) => ({ k, label, value: k === 'playbook_assessment_scores' ? scoresText(props[k]) : text(props[k]) }))
      .filter(f => f.value);
    if (!shown.length) return null;
    // A form question also travels as `question`, so the app can match it to a
    // challenge posted with the same question (lib/form-questions).
    const fields = shown.map(f => { const q = questionFor(f.k); return q ? { label: f.label, value: f.value, question: q } : { label: f.label, value: f.value }; });
    const at = shown.reduce((m, f) => Math.max(m, lastChange(history, f.k)), 0);
    const out = { key: it.key, title: it.title, kind: it.kind, fields, updatedAt: at || null };
    if (it.key === 'assessment') {
      const total = text(props.playbook_assessment_total), type = text(props.playbook_assessment_type), focus = text(props.playbook_assessment_focus);
      out.summary = [total && 'Total ' + total, type, focus && 'Focus: ' + focus].filter(Boolean).join(' · ');
    }
    return out;
  }).filter(Boolean).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}

exports.handler = withCors('POST, OPTIONS', 'Content-Type, Authorization', async function (event) {
  if (event.httpMethod !== 'POST') return reply(405, { error: 'POST only' });
  const missing = missingEnv().concat(missingHubspotEnv());
  if (missing.length) return reply(500, { error: 'Server is not configured (' + missing.join(', ') + ')' });
  try {
    const c = await verifiedMember(event);
    if (c.refuse) return c.refuse;
    if (!(await allow('completed-items', c.uid, 60, HOUR))) return reply(429, { error: 'Too many requests. Try again later.', code: 'wait' });
    const contact = await getContactWithHistory(c.email, PROPS);
    return reply(200, { ok: true, items: contact ? group(contact.properties, contact.history) : [] });
  } catch (e) {
    console.error('completed-items', e && e.message);
    return reply(502, { error: 'Could not load your completed files right now. Try again in a moment.' });
  }
});

module.exports._group = group;
module.exports._PROPS = PROPS;
