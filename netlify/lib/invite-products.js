/* Invite settings, one entry per product. Edit the wording here: nothing
 * else needs to change.
 *
 * Placeholders in the email text, filled in for each person:
 *   {product}      the product's name
 *   {lessonCount}  36 or 10, from the version picked
 *   {email}        the address the invite is for
 *   {date}         when the link expires, e.g. "Thursday, 2 October 2026"
 *   {site}         the site's own address, e.g. jj-twinthieves-preview.netlify.app
 *   {CODE}         that version's current join code
 *   {org}          the organization's name (the Playbook's invites)
 * The Join now button goes where the invite link points; it is not in the
 * text. Each line of `body` is its own paragraph ('' leaves a gap); `lead`
 * is the bold first line and `signoff` the closing lines.
 *
 * Twin Thieves (/api/tt-invite) has fixed programs, TT36 and TT10. The
 * Playbook (/api/invite) has none: the program is the organization's code,
 * which is also its join code, and there is no {lessonCount}.
 */
module.exports = {
  tt: {
    name: 'Twin Thieves Leadership',
    fromName: 'Jadin | Jones Team',
    fromEmail: 'charlie@jadin-jones.com',
    linkDays: 7,
    programs: {
      TT36: { label: 'Twin Thieves Leadership (36 lessons)', lessonCount: 36 },
      TT10: { label: 'Twin Thieves Leadership (10 lessons)', lessonCount: 10 }
    },
    email: {
      subject: "You're invited to {product}",
      lead: "You've been invited by the Jadin | Jones Team to join {product}.",
      body: [
        'Welcome! {product} is a series of {lessonCount} short video lessons on the fundamentals of great leadership. Watch at your own pace, work through the questions, and track your progress as you go.'
      ],
      button: 'Join now',
      afterButton: [
        'This link is just for you. Sign in with {email}. Use Continue with Google if your email is a Gmail or Google Workspace account, or Continue with Microsoft if it\'s Outlook or Microsoft 365. It works once and expires on {date}.',
        'Button not working? Go to {site} and enter the join code {CODE}.',
        'Questions? Just reply to this email.',
        "If you weren't expecting this invitation, you can ignore it."
      ],
      signoff: ['The Jadin | Jones Team', 'jadin-jones.com']
    }
  },
  playbook: {
    name: 'Championship Teams Playbook',
    fromName: 'Jadin | Jones Team',
    fromEmail: 'charlie@jadin-jones.com',
    linkDays: 7,
    email: {
      subject: "You're invited to the {product}",
      lead: "You've been invited by {org} to join the {product}.",
      body: [
        "Welcome! The {product} is your team's leadership program — short lessons and tools you work through at your own pace, with your progress saved as you go."
      ],
      button: 'Join now',
      afterButton: [
        "This link is just for you. Sign in with {email} — Continue with Google if it's Gmail/Google Workspace, or Continue with Microsoft if it's Outlook/Microsoft 365. It works once and expires on {date}.",
        'Button not working? Go to {site} and enter the join code {CODE}.',
        'Questions? Just reply to this email.'
      ],
      signoff: ['The Jadin | Jones Team', 'jadin-jones.com']
    }
  }
};
