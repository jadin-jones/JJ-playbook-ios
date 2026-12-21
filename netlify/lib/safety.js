/* Reporting a message, and blocking a person, in a Playbook group.
 *
 * Report: POST /api/members { action:'report', code, kind:'chat'|'dm', msgId,
 *   id (the conversation, for kind 'dm'), reason (optional, 300 characters) }.
 *   The server reads the message itself (the caller cannot hand it a body),
 *   saves a copy in reports/{auto id} for the admins, and emails them. The
 *   reporter is told "thanks" either way: a mail failure does not lose the
 *   report, it is still saved.
 *
 * Block: kept by the app on the blocker's own resp record, resp.blocked =
 *   [{ id: idkey, name }]. The app hides a blocked person's messages. The server
 *   reads the same list in dm.send, so neither person can start a conversation
 *   once either has blocked the other (see blockedEither).
 */
const { db } = require('./firebase-admin');
const { allow } = require('./rate-limit');
const { sendMail, missingMailEnv } = require('./mailer');
const { ADMINS } = require('./admins');

const COLL = 'jj_playbook';
const REASON_MAX = 300;
const BODY_KEEP = 600;

const str = t => (typeof t === 'string' ? t : '');
const esc = t => String(t == null ? '' : t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/* True when `list` (a resp.blocked value) holds this idkey. */
function holds(list, idkey) {
  return Array.isArray(list) && list.some(b => b && b.id === idkey);
}

/* True when either person has blocked the other. `a` and `b` are their parsed
   resp records, `ai` and `bi` their idkeys. */
function blockedEither(a, ai, b, bi) {
  return holds(a && a.blocked, bi) || holds(b && b.blocked, ai);
}

async function findMessage(c, code, body) {
  const msgId = str(body.msgId);
  if (body.kind === 'chat') {
    if (!/^[A-Za-z0-9_-]{1,60}$/.test(msgId)) return null;
    const s = await db().collection(COLL).doc('chat:' + code).get();
    const all = (s.exists && (s.data() || {}).messages) || [];
    const m = (Array.isArray(all) ? all : []).find(x => x && x.id === msgId);
    return m ? { from: m.authorIdkey || '', fromName: m.authorName || '', body: m.body || '', hasImage: !!m.imageUrl, at: m.createdAt || 0, where: 'Team chat' } : null;
  }
  if (body.kind === 'dm') {
    const id = str(body.id);
    if (id.indexOf(code + '__') !== 0 || !/^[A-Za-z0-9_-]{1,200}$/.test(id) || !/^[a-f0-9]{6,32}$/.test(msgId)) return null;
    const s = await db().collection('dms').doc(id).get();
    if (!s.exists) return null;
    const d = s.data() || {};
    if ((d.participants || []).indexOf(c.email) < 0) return null;       // only the two people in it
    const m = (Array.isArray(d.messages) ? d.messages : []).find(x => x && x.id === msgId);
    return m ? { from: m.from || '', fromName: (d.names || {})[m.from] || '', body: m.body || '', hasImage: !!m.imageUrl, at: m.createdAt || 0, where: 'Direct message' } : null;
  }
  return null;
}

async function report(c, code, body, ctx) {
  const { reply } = ctx;
  if (body.kind !== 'chat' && body.kind !== 'dm') return reply(400, { error: 'Bad report', code: 'bad-kind' });
  if ((!c.own || !c.own.name) && !c.isAdmin) return reply(403, { error: 'Only members of this group can report a message', code: 'not-member' });
  if (!(await allow('report', c.email, 20, 3600000)))
    return reply(429, { error: 'You have sent several reports. Try again a little later.', code: 'rate' });
  const m = await findMessage(c, code, body);
  if (!m) return reply(404, { error: 'That message is gone', code: 'gone' });
  if (m.from && m.from === c.idkey) return reply(400, { error: 'That is your own message. You can delete it instead.', code: 'own' });

  const reason = str(body.reason).trim().slice(0, REASON_MAX);
  const rec = {
    code, kind: body.kind, msgId: str(body.msgId), convId: body.kind === 'dm' ? str(body.id) : '',
    authorIdkey: m.from, authorName: m.fromName, body: String(m.body).slice(0, BODY_KEEP), hasImage: m.hasImage,
    messageAt: m.at, reporterEmail: c.email, reporterIdkey: c.idkey,
    reporterName: String((c.own && c.own.name) || '').trim(), reason, at: Date.now(), status: 'open'
  };
  const ref = await db().collection('reports').add(rec);

  let mailed = 0;
  if (!missingMailEnv().length) {
    const site = String(ctx.mailSite || ctx.siteUrl || 'https://playbook.jadin-jones.com').replace(/\/+$/, '');
    const org = String((c.org && c.org.name) || code);
    const subject = 'Reported message in ' + org + ' (' + m.where + ')';
    const lines = [
      'A member reported a message.', '',
      'Group: ' + org + ' (' + code + ')', 'Where: ' + m.where,
      'Written by: ' + (m.fromName || m.from || 'unknown'),
      'Reported by: ' + (rec.reporterName || rec.reporterEmail) + ' (' + rec.reporterEmail + ')',
      'Sent: ' + (m.at ? new Date(m.at).toUTCString() : 'unknown'),
      'Reason: ' + (reason || 'none given'), '',
      'Message:', m.body ? String(m.body).slice(0, BODY_KEEP) : (m.hasImage ? '(a photo)' : '(empty)'), '',
      'To remove it, open the Studio, find the group, and use Delete on the message (Team chat messages, or Direct messages report).',
      site, 'Report id: ' + ref.id
    ];
    const html = '<p>A member reported a message.</p><table cellpadding="4" style="font-family:Arial,sans-serif;font-size:14px">'
      + [['Group', org + ' (' + code + ')'], ['Where', m.where], ['Written by', m.fromName || m.from || 'unknown'],
        ['Reported by', (rec.reporterName || '') + ' (' + rec.reporterEmail + ')'],
        ['Sent', m.at ? new Date(m.at).toUTCString() : 'unknown'], ['Reason', reason || 'none given']]
        .map(r => '<tr><td><b>' + r[0] + '</b></td><td>' + esc(r[1]) + '</td></tr>').join('')
      + '</table><p><b>Message</b><br>' + (m.body ? esc(String(m.body).slice(0, BODY_KEEP)).replace(/\n/g, '<br>') : (m.hasImage ? '(a photo)' : '(empty)')) + '</p>'
      + '<p>To remove it, open the Studio, find the group, and use Delete on the message.<br><a href="' + esc(site) + '">' + esc(site) + '</a></p>'
      + '<p style="color:#667;font-size:12px">Report id: ' + esc(ref.id) + '</p>';
    for (const to of ADMINS) {
      try {
        await Promise.race([
          sendMail({ to, subject, text: lines.join('\n'), html, fromName: 'Jadin | Jones Playbook' }),
          new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 8000))
        ]);
        mailed++;
      } catch (e) { console.error('report email', e && e.message); }
    }
  }
  console.log('report', code, body.kind, 'mailed', mailed);
  return reply(200, { ok: true, id: ref.id });
}

module.exports = { report, holds, blockedEither, REASON_MAX };
