/* Copy a leader's answer to an admin-posed challenge into HubSpot.
 *
 * POST /api/challenge-answer   Authorization: Bearer <Firebase ID token>
 *   { id, answer }
 *
 * The app has already saved the answer in the leader's own resp: record (the
 * source of truth) before it calls this; this only mirrors it to the HubSpot
 * contact, so a failure here never loses an answer.
 *
 * The email is the verified token's, never the body's; the caller must be a
 * verified Playbook member or admin (lib/member-auth). Challenges are posted
 * per organization (challenges:CODE); the question is looked up here, only in
 * the caller's own organizations (members/{email}.orgs), never taken from the
 * body: an id not posted to one of them answers 404. 30 calls an hour per
 * account.
 *
 * HubSpot: read-modify-write of the contact property playbook_challenge_responses,
 * a JSON array of { id, question, answer, answeredAt }, one entry per
 * challenge (a new answer replaces that challenge's entry). If the property
 * holds something that is not a JSON array it is left alone (409), never
 * overwritten. No contact in HubSpot → { ok, hubspot:'no-contact' }.
 *
 * When the challenge asks the same question as a website form
 * (lib/form-questions), the answer is also written to that form's property
 * (e.g. buffalo_challenge_example), in the same PATCH, so the form side and
 * the coaching dashboard see the platform answer as the form answer.
 *
 * Env: FIREBASE_*, HUBSPOT_TOKEN.
 */
const { db, missingEnv } = require('../lib/firebase-admin');
const { withCors } = require('../lib/http');
const { allow, HOUR } = require('../lib/rate-limit');
const { getContact, patchContact, missingHubspotEnv } = require('../lib/hubspot');
const { verifiedMember, reply } = require('../lib/member-auth');
const { propForQuestion, formValue } = require('../lib/form-questions');

const COLL = 'jj_playbook';
const PROP = 'playbook_challenge_responses';
const MAX_ANSWER = 5000;
const MAX_PROP = 65000; // HubSpot's text property limit is 65,536 characters.

function parseVal(snap) {
  if (!snap || !snap.exists) return null;
  const raw = snap.get('value');
  if (typeof raw !== 'string') return null;
  try { const v = JSON.parse(raw); return v && typeof v === 'object' ? v : null; } catch (e) { return null; }
}

exports.handler = withCors('POST, OPTIONS', 'Content-Type, Authorization', async function (event) {
  if (event.httpMethod !== 'POST') return reply(405, { error: 'POST only' });
  const missing = missingEnv().concat(missingHubspotEnv());
  if (missing.length) return reply(500, { error: 'Server is not configured (' + missing.join(', ') + ')' });
  if ((event.body || '').length > MAX_ANSWER * 2 + 1000) return reply(413, { error: 'Too long' });
  try {
    const c = await verifiedMember(event);
    if (c.refuse) return c.refuse;
    if (!(await allow('challenge-answer', c.uid, 30, HOUR))) return reply(429, { error: 'Too many requests. Try again later.', code: 'wait' });

    let body;
    try { body = JSON.parse(event.body || '{}') || {}; } catch (e) { return reply(400, { error: 'Bad JSON' }); }
    const id = String(body.id || '');
    const answer = String(body.answer == null ? '' : body.answer).trim();
    if (!/^[A-Za-z0-9_-]{1,40}$/.test(id)) return reply(400, { error: 'Unknown challenge', code: 'bad-id' });
    if (!answer) return reply(400, { error: 'Write an answer first', code: 'empty' });
    if (answer.length > MAX_ANSWER) return reply(413, { error: 'Answers can be up to ' + MAX_ANSWER + ' characters', code: 'too-long' });

    const docs = await Promise.all(c.orgs.map(code => db().collection(COLL).doc('challenges:' + code).get().then(parseVal, () => null)));
    const ch = docs.reduce((hit, d) => hit || (d && Array.isArray(d.items) ? d.items.find(x => x && x.id === id) : null), null);
    if (!ch) return reply(404, { error: 'This challenge is no longer posted', code: 'no-challenge' });
    const title = String(ch.title || '').trim(), prompt = String(ch.prompt || '').trim();
    const question = title && prompt ? title + ': ' + prompt : (title || prompt);

    // The same question as one on a website form (lib/form-questions): the
    // answer also goes in that form's property, so both sides see one answer.
    const formQ = propForQuestion(prompt) || propForQuestion(title) || propForQuestion(question);
    // A number or choice field only takes a fitting answer (lib/form-questions).
    const formVal = formQ ? formValue(formQ, answer) : null;
    const formProp = formVal != null ? formQ : '';

    const contact = await getContact(c.email, [PROP]);
    if (!contact) return reply(200, { ok: true, hubspot: 'no-contact' });
    const raw = String(contact.properties[PROP] == null ? '' : contact.properties[PROP]).trim();
    let list = [];
    if (raw) {
      try { list = JSON.parse(raw); } catch (e) { list = null; }
      if (!Array.isArray(list)) {
        console.error('challenge-answer', PROP + ' is not a JSON array; left unchanged');
        return reply(409, { error: 'Saved in the Playbook; HubSpot was not updated.', code: 'hubspot-unreadable' });
      }
    }
    const entry = { id, question, answer, answeredAt: new Date().toISOString() };
    const at = list.findIndex(x => x && x.id === id);
    if (at >= 0) list[at] = entry; else list.push(entry);
    const out = JSON.stringify(list);
    if (out.length > MAX_PROP) return reply(413, { error: 'Saved in the Playbook; HubSpot was not updated (too much text).', code: 'hubspot-full' });
    const patch = { [PROP]: out };
    if (formProp) patch[formProp] = formVal;
    const ok = await patchContact(c.email, patch);
    return reply(200, Object.assign({ ok: true, hubspot: ok ? 'saved' : 'no-contact' }, formProp && ok ? { formProperty: formProp } : {}));
  } catch (e) {
    console.error('challenge-answer', e && e.message);
    return reply(502, { error: 'Saved in the Playbook; HubSpot was not updated.', code: 'hubspot' });
  }
});
