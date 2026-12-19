/* Last-resort logins: one email/password user per group, already marked
 * verified so nobody has to click an emailed link. The address does not need
 * a real mailbox.
 *
 *   EMERGENCY_PW='the-password' node scripts/emergency-logins.js \
 *       --project test-6b2ab --live  email=CODE  email=CODE ...
 *   add --apply to make the changes (without it, nothing is written)
 */
const { admin, db, missingEnv } = require('../netlify/lib/firebase-admin');

const LIVE_PROJECT = 'test-6b2ab';
const COLL = 'jj_playbook';
const cleanCode = s => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12);
const fail = m => { console.error('\n' + m + '\n'); process.exit(1); };

const argv = process.argv.slice(2);
let project = '', apply = false, live = false; const pairs = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--project') project = String(argv[++i] || '');
  else if (a === '--apply') apply = true;
  else if (a === '--live') live = true;
  else if (/^[^=\s]+@[^=\s]+=[A-Za-z0-9]+$/.test(a)) { const [e, c] = a.split('='); pairs.push({ email: e.toLowerCase(), code: cleanCode(c) }); }
  else fail('Unknown argument ' + a);
}

(async () => {
  if (!project) fail('Name the project: --project <id>');
  const missing = missingEnv();
  if (missing.length) fail('Missing credentials: ' + missing.join(', '));
  if (project !== process.env.FIREBASE_PROJECT_ID) fail('--project ' + project + ' does not match the credentials (' + process.env.FIREBASE_PROJECT_ID + ').');
  if (project === LIVE_PROJECT && !live) fail('That is the live project. Add --live to confirm.');
  const pw = process.env.EMERGENCY_PW || '';
  if (pw.length < 6) fail('Set EMERGENCY_PW to the password (6+ characters).');
  if (!pairs.length) fail('Give at least one email=CODE pair.');

  console.log((apply ? 'APPLYING to ' : 'DRY RUN on ') + project + '\n');
  for (const { email, code } of pairs) {
    const orgSnap = await db().collection(COLL).doc('org:' + code).get();
    let org = null;
    try { org = JSON.parse(orgSnap.get('value')); } catch (e) { /* missing */ }
    if (!org) { console.log('SKIP  ' + email + ': no program with code ' + code); continue; }
    const allow = Array.isArray(org.allowlist) ? org.allowlist : [];
    const listed = !allow.length || allow.indexOf(email) >= 0;

    let user = null;
    try { user = await admin.auth().getUserByEmail(email); } catch (e) { if (e.code !== 'auth/user-not-found') throw e; }
    console.log((user ? 'UPDATE ' : 'CREATE ') + email + '  verified, password set, joins ' + (org.name || code) + ' (' + code + ')');
    if (!listed) console.log('  NOTE: ' + (org.name || code) + ' has an approved list and ' + email + ' is not on it. Add it in Studio or the join will be refused.');
    if (!apply) continue;

    if (user) await admin.auth().updateUser(user.uid, { password: pw, emailVerified: true, disabled: false });
    else await admin.auth().createUser({ email, password: pw, emailVerified: true });
    await db().collection('members').doc(email).set({
      email, orgs: admin.firestore.FieldValue.arrayUnion(code),
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true });
  }
  console.log(apply ? '\nDone.' : '\nNothing written. Add --apply to do it.');
})().catch(e => fail(e && e.message || String(e)));
