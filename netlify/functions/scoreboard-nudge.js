/* The Scoreboard's halfway nudge: about two weeks after a program's monthly
 * check-in, one phone notification to each leader who has a commitment and
 * has not said whether it is on track. Runs every hour (netlify.toml); the
 * work, and the once-a-month rule, live in scoreboard.js.
 *
 * Only the live site sends, like the Momentum messages. SCOREBOARD_NUDGE_ON=1
 * turns it on elsewhere; SCOREBOARD_NUDGE_OFF=1 stops it anywhere.
 */
const { missingEnv } = require('../lib/firebase-admin');
const M = require('../lib/momentum');
const sb = require('./scoreboard');

const LIVE_PROJECT = 'test-6b2ab';

exports.handler = async function () {
  if (M.env('SCOREBOARD_NUDGE_OFF') === '1') return { statusCode: 200, body: 'off' };
  if (M.env('FIREBASE_PROJECT_ID') !== LIVE_PROJECT && M.env('SCOREBOARD_NUDGE_ON') !== '1')
    return { statusCode: 200, body: 'not the live project' };
  const missing = missingEnv();
  if (missing.length) { console.error('scoreboard-nudge: missing env ' + missing.join(', ')); return { statusCode: 500, body: 'not configured' }; }
  try {
    const out = await sb.nudge(Date.now(), M.pushEach, M.siteUrl);
    console.log('scoreboard-nudge', JSON.stringify(out));
    return { statusCode: 200, body: JSON.stringify(out) };
  } catch (e) {
    console.error('scoreboard-nudge failed', e && e.message);
    return { statusCode: 500, body: 'failed' };
  }
};
