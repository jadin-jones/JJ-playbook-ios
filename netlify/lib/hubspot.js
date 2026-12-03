/* HubSpot contacts, by email, for the Completed Items functions.
 *
 *   getContact(email, props) -> { properties } | null (no such contact)
 *   getContactWithHistory(email, props)
 *                            -> { id, properties, history } | null, where
 *                               history[prop] is HubSpot's propertiesWithHistory
 *                               list ([{ value, timestamp, ... }], newest first)
 *   patchContact(email, props)  -> true | false (no such contact)
 * Anything else (no token, HubSpot down, a bad answer, a timeout) throws an
 * Error whose message is safe to log: it never holds the token.
 *
 * Env: HUBSPOT_TOKEN, a HubSpot private app token with
 * crm.objects.contacts.read and crm.objects.contacts.write.
 */
const BASE = 'https://api.hubapi.com/crm/v3/objects/contacts/';
const TIMEOUT_MS = 8000;

const missingHubspotEnv = () => (String(process.env.HUBSPOT_TOKEN || '').trim() ? [] : ['HUBSPOT_TOKEN']);

async function call(method, url, body) {
  if (missingHubspotEnv().length) throw new Error('hubspot not configured: missing HUBSPOT_TOKEN');
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  try {
    const r = await fetch(url, {
      method,
      headers: Object.assign({ Authorization: 'Bearer ' + String(process.env.HUBSPOT_TOKEN).trim() },
        body ? { 'Content-Type': 'application/json' } : {}),
      body: body ? JSON.stringify(body) : undefined,
      signal: ctl.signal
    });
    if (r.status === 404) return null;
    if (!r.ok) {
      /* HubSpot's error category (e.g. VALIDATION_ERROR for a property the
         portal does not have) goes to the log; its message does not, since it
         can repeat the values sent (a member's answer). */
      let cat = '';
      try { const j = await r.json(); cat = String((j && j.category) || '').replace(/[^A-Z_]/g, '').slice(0, 40); } catch (e) {}
      if (cat) console.error('hubspot', method, r.status, cat);
      throw new Error('hubspot ' + method + ' ' + r.status);
    }
    return await r.json();
  } catch (e) {
    if (e && e.name === 'AbortError') throw new Error('hubspot ' + method + ' timeout');
    throw new Error(String((e && e.message) || e).slice(0, 200));
  } finally { clearTimeout(t); }
}

const contactUrl = (email, query) => BASE + encodeURIComponent(email) + '?idProperty=email' + (query || '');

async function getContact(email, props) {
  const j = await call('GET', contactUrl(email, '&properties=' + props.map(encodeURIComponent).join(',')));
  return j ? { properties: (j && j.properties) || {} } : null;
}

const shape = j => ({ id: j.id, properties: j.properties || {}, history: j.propertiesWithHistory || {} });

/* One read by email with the values and their history. Should HubSpot refuse
   idProperty together with propertiesWithHistory (a 400), the contact's id is
   looked up by email first and the history read by id. */
async function getContactWithHistory(email, props) {
  const list = props.map(encodeURIComponent).join(',');
  const q = '&properties=' + list + '&propertiesWithHistory=' + list;
  try {
    const j = await call('GET', contactUrl(email, q));
    return j ? shape(j) : null;
  } catch (e) {
    if (!/ 400$/.test(e.message)) throw e;
  }
  const who = await call('GET', contactUrl(email));
  if (!who || !who.id) return null;
  const j = await call('GET', BASE + encodeURIComponent(who.id) + '?' + q.slice(1));
  return j ? shape(j) : null;
}

async function patchContact(email, props) {
  const j = await call('PATCH', contactUrl(email), { properties: props });
  return j !== null;
}

module.exports = { getContact, getContactWithHistory, patchContact, missingHubspotEnv };
