/* The questions on the website (HubSpot) forms, and the contact property each
 * answer is stored in. A challenge posted in Studio whose question is the
 * same text as one of these is the same question: completed-items shows the
 * form's question as each field's label, so the app can tell that a form
 * answer already answers that challenge, and challenge-answer writes a
 * platform answer to the same property, so the form side (and the coaching
 * dashboard, which reads these properties) sees it too.
 *
 * "Same text" ignores case, spacing, curly vs straight quotes and the
 * punctuation at the end; any other difference makes it a different question.
 * Keep each question word for word as it is on the form.
 */
const FORM_QUESTIONS = [
  ['ctc_responsibilities', 'In simple terms, what are you responsible for in your role?'],
  ['ctc_time_in_role', 'How long have you been in your current role?'],
  ['ctc_direct_reports', 'How many people report directly to you?'],
  ['ctc_strengths', 'What are your greatest strengths as a leader?'],
  ['ctc_improve', 'Where can you improve the most as a leader?'],
  ['ctc_12mo_result', 'What is your top goal for you as a leader in the next 12 months?'],
  ['ctc_obstacle', "What is the toughest challenge you think you'll have to overcome to achieve that goal?"],
  ['ctc_personal_win', 'What is one personal win that you are proud of within the last six months?'],
  ['ctc_professional_win', 'What is one professional win that you are proud of within the last six months?'],
  ['ctc_attendance', 'Will you attend in person or virtually?'],
  ['buffalo_challenge_example', 'Over the last two weeks, what is at least one example when you were the buffalo?']
];

const normQuestion = q => String(q == null ? '' : q)
  .replace(/[‘’‛′]/g, "'").replace(/[“”″]/g, '"')
  .toLowerCase().replace(/\s+/g, ' ').trim().replace(/[\s.?!:;,]+$/, '');

const BY_NORM = new Map(FORM_QUESTIONS.map(([prop, q]) => [normQuestion(q), prop]));

/* The form property a question is stored in, or '' when it is not a form question. */
const propForQuestion = q => { const k = normQuestion(q); return (k && BY_NORM.get(k)) || ''; };
const questionFor = prop => { const hit = FORM_QUESTIONS.find(x => x[0] === prop); return hit ? hit[1] : ''; };

module.exports = { FORM_QUESTIONS, normQuestion, propForQuestion, questionFor };
