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
/* Every release time below was first seen long ago, so the hold is not in play. */
const longAgo = () => { const s = {}; [community, other].forEach(o => { s[o.code] = {};
  T.plan([o], programs, {}, 0).seen[o.code] && Object.entries(T.plan([o], programs, {}, 0).seen[o.code]).forEach(([k, v]) => { s[o.code][k] = { at: v.at, seen: 1 }; }); });
  return s; };
const names = now => T.plan([community, other, tt], programs, longAgo(), Date.parse(now)).due.map(r => r.org.code + ':' + r.m.id).sort();

// the organization's own Studio date wins, at 7am Central, and only for that organization
assert.deepStrictEqual(names('2026-12-18T12:59:00Z'), []);
assert.deepStrictEqual(names('2026-12-18T13:05:00Z'), ['COMMUNITY26:twin']);
assert.deepStrictEqual(names('2027-01-01T13:05:00Z'), ['COMMUNITY26:energy']);
// its own date beats the master date
assert.deepStrictEqual(names('2027-02-01T13:05:00Z'), ['COMMUNITY26:execute']);
// no backlog once the window has passed
assert.deepStrictEqual(names('2026-12-20T13:05:00Z'), []);
// no exact date: start + order x 30 days, mailed at the next 7am Central
assert.deepStrictEqual(names('2026-12-10T13:05:00Z'), ['ACME26:energy']);
// master date for an organization with none of its own
assert.deepStrictEqual(names('2027-03-01T13:05:00Z'), ['ACME26:execute']);
// force-unlocked by hand: no email
other.forceUnlocked.energy = true;
assert.deepStrictEqual(names('2026-12-10T13:05:00Z'), []);


/* ---- the 12-hour hold ---- */
const H = 3600000, at18 = Date.parse('2026-12-18T13:00:00Z');
const dueAt = (seenByCode, now) => T.plan([community], programs, seenByCode, now).due.map(r => r.m.id);
// first sight of a date: recorded, nothing mailed, even though it is already due
let p1 = T.plan([community], programs, {}, at18 + 5 * 60000);
assert.deepStrictEqual(p1.due, []);
assert.deepStrictEqual(p1.changed, ['COMMUNITY26']);
assert.strictEqual(p1.seen.COMMUNITY26.twin.seen, at18 + 5 * 60000);
// still held 11 hours on, mailed after 12
assert.deepStrictEqual(dueAt(p1.seen, at18 + 11 * H), []);
assert.deepStrictEqual(dueAt(p1.seen, at18 + 12 * H + 6 * 60000), ['twin']);
// a date seen well ahead goes out on time, and nothing is rewritten
const early = T.plan([community], programs, {}, at18 - 48 * H);
const onTime = T.plan([community], programs, early.seen, at18 + 60000);
assert.deepStrictEqual(onTime.due.map(r => r.m.id), ['twin']);
assert.deepStrictEqual(onTime.changed, []);
// changing a date restarts the hold; a date set in the past beyond the window never mails
const moved = Object.assign({}, community, { releaseDates: Object.assign({}, community.releaseDates, { twin: '2026-12-19' }) });
const p2 = T.plan([moved], programs, early.seen, at18 + 20 * H);
assert.strictEqual(p2.seen.COMMUNITY26.twin.seen, at18 + 20 * H);
assert.deepStrictEqual(T.plan([moved], programs, p2.seen, at18 + 30 * H).due, []);
assert.deepStrictEqual(T.plan([moved], programs, p2.seen, at18 + 33 * H).due.map(r => r.m.id), ['twin']);
const past = Object.assign({}, community, { releaseDates: { twin: '2026-12-10' } });
const p3 = T.plan([past], programs, {}, at18);
assert.deepStrictEqual(T.plan([past], programs, p3.seen, at18 + 13 * H).due, []);

const mail = T.render({ orgName: 'A & B <Co>', fundName: 'Energy', link: 'https://playbook.jadin-jones.com/?go=fund%3Aenergy' });
assert.ok(mail.subject === 'Energy is now open in A & B <Co>');
assert.ok(mail.html.includes('A &amp; B &lt;Co&gt;') && !mail.html.includes('<Co>'));
assert.ok(mail.html.includes('Open the fundamental') && mail.html.includes('?go=fund%3Aenergy') && mail.text.includes('Energy is now open.'));
require('fs').writeFileSync('/tmp/release-email-preview.html',
  T.render({ orgName: 'Championship Teams Community', fundName: 'The Twin Thieves', link: 'https://playbook.jadin-jones.com/?go=fund%3Atwin' }).html);
console.log('release-email: all checks passed');
