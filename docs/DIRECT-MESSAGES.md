# Direct messages

One member to another, inside one Playbook group. Twin Thieves never has them.

## What members see

- **Chat** opens on the team chat as before. Where the group has direct
  messages on, a switch at the top reads **Team chat | Direct messages**,
  each with its own unread count. The Chat tab's badge counts both.
- **Direct messages** lists their conversations, newest first, with unread
  counts. **+ New message** searches the group by name; someone who has
  switched direct messages off shows "Not taking direct messages" and can't
  be picked.
- A conversation uses the group chat's room: text, photos, emoji, Copy and
  Delete (your own). No reactions, replies, pins or edits.
- Under the inbox: "The Jadin | Jones team can review direct messages to keep
  the community safe."
- **My Profile → Direct messages** is each member's own switch. Off: nobody
  can message them and they can't send. Their history stays readable. If
  either person is off, the conversation's field is replaced by a note.

## Notifications

- **Push** to the recipient's devices (`push:CODE:idkey`, `push:idkey`) on
  every message, opening that conversation (`?go=dm:CODE:IDKEY`).
- **Email** to the recipient: "{Name} sent you a direct message" with a
  **Read and reply** button. It names the sender and group, never the message.
  At most one per conversation per recipient every 30 minutes
  (`mailedAt` on the conversation). Sent through `netlify/lib/mailer.js`
  (`SMTP_USER`, `SMTP_PASS`, already set on both sites). Links go to
  `RELEASE_EMAIL_SITE`, else dev.playbook / playbook.jadin-jones.com by project.

## Studio

- Organization card: **Direct messages are ON/OFF** (`org:CODE.dmEnabled`,
  off by default; staged like the other switches, then Save). Members only see
  them where team chat is on too.
- **Direct messages report** (organization card, under Team chat messages):
  every message in that group, newest first, "From → To", with search and
  Delete (removes it for both people).

## Storage and checks

| | |
|---|---|
| `dms/{CODE__idkeyA__idkeyB}` | `{ code, idkeys, participants (emails), names, messages[], lastAt, lastFrom, lastBody, mailedAt }`; newest 300 messages, under ~850 KB |
| `dmprefs/{email}` | `{ off, updatedAt }`, written by the member |

- Only `/api/members` writes `dms/` (actions `dm-send`, `dm-delete`;
  `netlify/lib/dm.js`). A send needs: the group's switch on, both people in
  the group (record, `members/{email}.orgs`, no `rev:`), neither switched off,
  under 2,000 characters, a JPEG/PNG photo under ~160 KB, and under 120 sends
  an hour per member.
- The app reads and writes nothing in `dms/` or `dmprefs/` itself: the inbox
  is `GET /api/members?code=CODE&dm=list` (polled every 4 s on a
  conversation, 10 s otherwise, 30 s in the background), the switch is
  `dm-pref`, the Studio report is `dm-report` (admins only). So it works
  without publishing any rules.
- `firestore.rules` still has matching rules for `dms/` and `dmprefs/`
  (participants/admins read, nobody writes from the app), ready if the app
  ever listens directly. Publishing them is optional.
- Admins may send to a member without a record of their own in the group
  (shown as "Jadin | Jones Team").
- `GET /api/members` adds `dmOff` per member where the group has them on.

Tests: `node test/dm/run.js` (49 checks, no network);
`npm --prefix test/rules test` adds 24 direct-message cases (needs the
Firestore emulator).

## Report and Block

- **Report** (the message's ⋯ menu, on someone else's message, in team chat and
  in a direct message): asks for an optional reason, then
  `POST /api/members {action:'report', kind:'chat'|'dm', msgId, id, reason}`.
  `netlify/lib/safety.js` reads the message itself (the app cannot send its
  own text), saves a copy in `reports/{id}` (status `open`) and emails every
  address in `netlify/lib/admins.js`. A mail failure does not lose the report.
  A member may send 20 an hour. Admins remove a message with Delete in the
  Studio (Team chat messages, or Direct messages report).
- **Block** (the same menu): kept on the blocker's own record,
  `resp.blocked = [{id, name, at}]`. Their app hides that person's team-chat
  and direct messages, and drops the conversation from the inbox and the
  New message list. `dm-send` refuses either way ("You blocked this person"
  to the blocker; "You cannot message this person" to the other, who is not
  told they were blocked). **My Profile -> Blocked people** lists them with
  Unblock. Blocking does not report anyone.
- Tests: `node test/safety/run.js`.

## To turn it on

1. Deployed with the site (main → live, develop → Dev). Nothing to publish.
2. Studio → the group → **Direct messages are OFF** → ON → Save.
