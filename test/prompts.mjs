/* The built-in instructions in site/v2/engine.js are v1's prompts word for word. This
 * expands each template and compares it with the shipped v1 function that produced the
 * same prompt, for every count of other models the room can have. */
import { createRequire } from 'module';
import { loadV1 } from './lib/v1.mjs';

const E = createRequire(import.meta.url)(process.env.ENGINE || '../site/v2/engine.js');
const v1 = loadV1(async () => { throw new Error('no network in this test'); });
v1.restoreDate();

let bad = 0;
const same = (name, a, b) => {
  if (a === b) { console.log(`PASS  ${name}`); return; }
  bad++;
  let i = 0; while (i < a.length && a[i] === b[i]) i++;
  console.log(`FAIL  ${name}\n        differs at ${i}: v2 ${JSON.stringify(a.slice(i, i + 40))} / v1 ${JSON.stringify(b.slice(i, i + 40))}`);
};

const date = 'Tuesday 15 December 2026';
const others = '--- GPT (OpenAI) said ---\nAn answer.\n\n--- Grok (xAI) said ---\nAnother {question} answer.';
for (let n = 1; n <= 4; n++) {
  same(`critique, ${n} other${n === 1 ? '' : 's'}`, E.expand(E.BUILTIN.critique, {
    'other answers': others,
    'who else was': n === 1 ? 'another AI model, from another company, was'
      : n + ' other AI models, from ' + n + ' other companies, were',
    'it or each of them': n === 1 ? 'it' : 'each of them',
  }), v1.PROMPTS.critique(others, n));
}
same('reconsider', E.expand(E.BUILTIN.reconsider, { 'other answers': others }), v1.PROMPTS.reconsider(others));
same('exchange', E.expand(E.BUILTIN.exchange, { 'other answers': others }), v1.PROMPTS.exchange(others));
same('ask', E.expand(E.BUILTIN.ask, { question: 'Q {date}?' }), v1.PROMPTS.independent('Q {date}?'));
same('blind system prompt', E.expand(E.BUILTIN.blind, { date }), v1.systemBlind(date));
same('room system prompt', E.expand(E.BUILTIN.room, { you: 'Muse (Meta)', date, room: 'A, B and C' }),
  v1.systemRoom('Muse (Meta)', date, 'A, B and C'));
for (const absent of ['', 'Grok (xAI) was seated but produced no usable answer in any round; do not attribute a position to it.']) {
  same(`synthesis${absent ? ', with an absent seat' : ''}`,
    E.expand(E.BUILTIN.synthesis, { roster: '2 models — A and B —', question: 'Why?', absent: absent ? ' ' + absent : '', conversation: others }),
    v1.synthPrompt('Why?', others, '2 models — A and B —', absent));
}
// Inserted text is never expanded again: a model writing a placeholder inserts nothing.
same('placeholders in inserted text stay literal',
  E.expand('{message}', { message: 'see {question} and {other answers}', question: 'LEAK' }),
  'see {question} and {other answers}');

console.log(bad ? `\n${bad} FAILED` : '\nEvery built-in instruction matches v1.');
process.exit(bad ? 1 : 0);
