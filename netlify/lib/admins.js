/* The admin addresses, one list for every Netlify function and script.
 * The same three are in firestore.rules (isAdmin) and in the app
 * (ADMIN_EMAILS in public/index.html); change all three together.
 * A Microsoft sign-in is never an admin, whatever its address.
 */
// lucas@jadin-jones.com was removed in Dec 2026 so he signs in as a member.
// firestore.rules still lists him in isAdmin until the rules are next published.
const ADMINS = ['charlie@jadin-jones.com', 'review@jadin-jones.com'];
module.exports = { ADMINS };
