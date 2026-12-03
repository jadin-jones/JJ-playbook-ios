/* HubSpot contacts, by email, for the Completed Items functions.
 *
 *   getContact(email, props) -> { properties } | null (no such contact)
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
    if (!r.ok) throw new Error('hubspot ' + method + ' ' + r.status);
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

async function patchContact(email, props) {
  const j = await call('PATCH', contactUrl(email), { properties: props });
  return j !== null;
}

module.exports = { getContact, patchContact, missingHubspotEnv };
