/* node test/release-email/run.js — the release rules, no Firestore or SMTP. */
const assert = require('assert');
const Module = require('module');
const orig = Module._load;
Module._load = function (req, ...rest) {           // the libs need live credentials
  if (/lib\/firebase-admin$/.test(req)) return { admin: {}, db: () => ({}), missingEnv: () => [] };
  if (/lib\/mailer$/.test(req)) return { sendMail: async () => true, missingMailEnv: () => [] };
  return orig.call(this, req, ...rest);
};
const T = require('../../netlify/functions/release-email.js')._test;
const iso = t => new Date(t).toISOString();

// 8:00am Central, in winter (UTC-6) and summer (UTC-5)
assert.strictEqual(iso(T.centralAt('2026-12-18', 7)), '2026-12-18T13:00:00.000Z');
assert.strictEqual(iso(T.centralAt('2027-07-01', 7)), '2027-07-01T12:00:00.000Z');
// first 7am Central at or after an instant
assert.strictEqual(iso(T.nextCentralHour(Date.parse('2027-01-10T06:00:00Z'), 7)), '2027-01-10T13:00:00.000Z');
assert.strictEqual(iso(T.nextCentralHour(Date.parse('2027-01-10T15:00:00Z'), 7)), '2027-01-11T13:00:00.000Z');

const master = { modules: [
  { id: 'twin', name: 'The Twin Thieves', order: 0 },
  { id: 'energy', name: 'Energy', order: 1 },
  { id: 'execute', name: 'Execute', order: 2, releaseDate: '2027-03-01' },
  { id: 'deepwork', name: 'Deep Work', order: 1 },
  { id: 'onboarding', name: 'Onboarding', order: 0 }
] };
const community = { code: 'COMMUNITY26', name: 'Championship Teams Community', startDate: Date.parse('2026-12-15T06:00:00Z'),
  releaseDates: { twin: '2026-12-18', energy: '2027-01-01', execute: '2027-02-01' } };
const other = { code: 'ACME26', name: 'Acme', startDate: Date.parse('2026-11-10T06:00:00Z'), forceUnlocked: {} };
const tt = { code: 'TT10', name: 'Twin Thieves', startDate: 1, releaseDates: { twin: '2026-12-18' } };
const programs = { master: { y1: master }, override: {} };
const names = now => T.plan([community, other, tt], programs, Date.parse(now)).map(r => r.org.code + ':' + r.m.id).sort();

// the organization's own Studio date wins, at 7am Central, and only for that organization
assert.deepStrictEqual(names('2026-12-18T12:59:00Z'), []);
assert.deepStrictEqual(names('2026-12-18T13:05:00Z'), ['COMMUNITY26:twin']);
assert.deepStrictEqual(names('2027-01-01T13:05:00Z'), ['COMMUNITY26:energy']);
// its own date beats the master date
assert.deepStrictEqual(names('2027-02-01T13:05:00Z'), ['COMMUNITY26:execute']);
// only in the hour from 7:00am Central: 7:50 yes, 8:00 no, later that day no, next day no
assert.deepStrictEqual(names('2026-12-18T13:50:00Z'), ['COMMUNITY26:twin']);
assert.deepStrictEqual(names('2026-12-18T14:00:00Z'), []);
assert.deepStrictEqual(names('2026-12-18T20:00:00Z'), []);
assert.deepStrictEqual(names('2026-12-19T13:05:00Z'), []);
// a send that already began keeps going past the hour (for up to 12 hours), one that never began does not
const began = new Set(['COMMUNITY26:twin']);
const withStarted = now => T.plan([community, other, tt], programs, Date.parse(now), began).map(r => r.org.code + ':' + r.m.id).sort();
assert.deepStrictEqual(withStarted('2026-12-18T20:00:00Z'), ['COMMUNITY26:twin']);
assert.deepStrictEqual(withStarted('2026-12-19T13:05:00Z'), []);
assert.deepStrictEqual(withStarted('2027-01-01T20:00:00Z'), []);
// no exact date: start + order x 30 days, mailed at the next 7am Central
assert.deepStrictEqual(names('2026-12-10T13:05:00Z'), ['ACME26:energy']);
// master date for an organization with none of its own
assert.deepStrictEqual(names('2027-03-01T13:05:00Z'), ['ACME26:execute']);
// force-unlocked by hand: no email
other.forceUnlocked.energy = true;
assert.deepStrictEqual(names('2026-12-10T13:05:00Z'), []);


const mail = T.render({ orgName: 'A & B <Co>', fundName: 'Energy', link: 'https://playbook.jadin-jones.com/?go=fund%3Aenergy' });
assert.ok(mail.subject === 'Energy is now open in A & B <Co>');
assert.ok(mail.html.includes('A &amp; B &lt;Co&gt;') && !mail.html.includes('<Co>'));
assert.ok(mail.html.includes('Viewing on your phone?') && mail.text.includes('Viewing on your phone?'));
assert.ok(mail.html.includes('Open the fundamental') && mail.html.includes('?go=fund%3Aenergy') && mail.text.includes('Energy is now open.'));
/* ---- the log of who it went to ---- */
const R = { org: { code: 'COMMUNITY26', name: 'Community' }, m: { id: 'twin', name: 'Twin Thieves' }, at: 5 };
const l1 = T.mergeLog(null, R, { sent: { 'a@x.com': { name: 'A', t: 1 } }, failed: { 'b@x.com': { name: 'B', t: 1, why: '550 no such user' } }, skipped: [{ name: 'C', why: 'No email address on record' }] }, true, 10);
assert.deepStrictEqual(Object.keys(l1.sent), ['a@x.com']);
assert.strictEqual(l1.failed['b@x.com'].why, '550 no such user');
assert.strictEqual(l1.skipped.length, 1);
// a later run that gets through to B moves B to sent; a cut-short run keeps the earlier skipped list
const l2 = T.mergeLog(l1, R, { sent: { 'b@x.com': { name: 'B', t: 2 } }, failed: {}, skipped: [] }, false, 20);
assert.deepStrictEqual(Object.keys(l2.sent).sort(), ['a@x.com', 'b@x.com']);
assert.deepStrictEqual(l2.failed, {});
assert.strictEqual(l2.skipped.length, 1);
// a failure never displaces an earlier success
const l3 = T.mergeLog(l2, R, { sent: {}, failed: { 'a@x.com': { name: 'A', t: 3, why: 'x' } }, skipped: [] }, true, 30);
assert.deepStrictEqual(l3.failed, {});


/* ---- early access for one organization in a community ---- */
{
  const org = { code: 'COMMUNITY26', name: 'Championship Teams Community', startDate: Date.parse('2026-12-15T07:00:00Z'),
    orgsList: [{ name: 'Foth' }, { name: 'Evans Transportation' }, { name: 'Grande Cheese Company' }],
    earlyByOrg: { Foth: '2027-01-04' } };
  assert.strictEqual(T.orgFromEmail('jane@foth.com', ['Foth', 'Evans Transportation']), 'Foth');
  assert.strictEqual(T.orgFromEmail('bob@evanstransport.com', ['Foth', 'Evans Transportation']), 'Evans Transportation');
  assert.strictEqual(T.orgFromEmail('x@gmail.com', ['Foth']), '');
  const at = T.centralAt('2027-01-04', 7);
  assert.strictEqual(T.earlyPlan([org], at + 60000).length, 1, 'due at 7am');
  assert.strictEqual(T.earlyPlan([org], at - 60000).length, 0, 'not before');
  assert.strictEqual(T.earlyPlan([org], at + T.WINDOW + 1).length, 0, 'not after the hour');
  assert.strictEqual(T.earlyPlan([org], at + T.WINDOW + 1, new Set(['COMMUNITY26:early-foth'])).length, 1, 'a send that began keeps going');
  assert.strictEqual(T.earlyPlan([org], at + T.CATCHUP + 1, new Set(['COMMUNITY26:early-foth'])).length, 0, 'but not forever');
  assert.strictEqual(T.earlyPlan([Object.assign({}, org, { earlyByOrg: null })], at + 60000).length, 0);
  assert.strictEqual(T.toldEarly(org, 'jane@foth.com', at + 86400000), true, 'Foth was told early');
  assert.strictEqual(T.toldEarly(org, 'jane@foth.com', at - 86400000), false, 'a release before the early date still mails');
  assert.strictEqual(T.toldEarly(org, 'bob@evanstransport.com', at + 86400000), false, 'others follow the normal dates');
  /* an early date limited to some fundamentals only covers those */
  const some = Object.assign({}, org, { earlyOnly: { Foth: ['energy', 'execute'] } });
  assert.deepStrictEqual(T.earlyOnlyFor(some, 'Foth'), ['energy', 'execute']);
  assert.strictEqual(T.toldEarly(some, 'jane@foth.com', at + 86400000, 'energy'), true, 'a picked fundamental was covered');
  assert.strictEqual(T.toldEarly(some, 'jane@foth.com', at + 86400000, 'ero'), false, 'an unpicked one still mails');
  assert.strictEqual(T.toldEarly(org, 'jane@foth.com', at + 86400000, 'ero'), true, 'no list covers everything');
  const m = T.render({ orgName: 'X', fundName: 'Early access is open', link: 'https://x/', subject: 'Early access for Foth', eyebrow: 'Early access', lede: 'Open for Foth.', button: 'Open the Playbook' });
  assert.ok(/Early access for Foth/.test(m.subject) && /Open the Playbook/.test(m.html) && !/Open the fundamental/.test(m.html));
}
require('fs').writeFileSync('/tmp/release-email-preview.html',
  T.render({ orgName: 'Championship Teams Community', fundName: 'The Twin Thieves', link: 'https://playbook.jadin-jones.com/?go=fund%3Atwin' }).html);
console.log('release-email: all checks passed');
