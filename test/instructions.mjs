/* Release 2: instructions the user can see and change (requirements C1–C9). Every
 * assertion is about what was actually sent.
 *   node test/instructions.mjs
 */
import { createRequire } from 'module';
import { readFileSync } from 'fs';
import { makeStub, defaultScript } from './lib/stub.mjs';

const E = createRequire(import.meta.url)(process.env.ENGINE || '../site/v2/engine.js');
const fixture = JSON.parse(readFileSync(new URL('./fixtures/deliberate-v1.json', import.meta.url), 'utf8'));
const ALL = E.SEATS.map(s => s.id);

let failures = 0;
const results = [];
async function test(name, fn) {
  try { await fn(); results.push(`PASS  ${name}`); }
  catch (e) { failures++; results.push(`FAIL  ${name}\n        ${String(e.message).split('\n').join('\n        ')}`); }
}
function check(cond, msg) { if (!cond) throw new Error(msg); }
function room(script = defaultScript, team = ALL) {
  const stub = makeStub(script);
  globalThis.fetch = stub.fetch;
  const conv = E.newConversation({ question: fixture.question, team, date: fixture.date });
  return { stub, conv, step: spec => E.runStep(conv, spec, { key: 'k' }) };
}
const last = c => c.body.messages.at(-1).content;
const joined = c => c.body.messages.map(m => m.content).join('\n');

await test('An edit applies to its step alone, and is kept as sent (C4, C7)', async () => {
  const { stub, conv, step } = room();
  await step({ kind: 'ask' });
  await step({ kind: 'review' });
  const n = stub.calls.length;
  await step({ kind: 'review', instructions: { reconsider: 'EDITED-RECONSIDER {other answers}' } });
  const edited = stub.calls.slice(n);
  check(edited.length === 5 && edited.every(c => last(c).startsWith('EDITED-RECONSIDER --- ')), 'the edit was not sent');
  check(E.editedKeys(conv.steps[2]).join() === 'reconsider', `edited keys: ${E.editedKeys(conv.steps[2])}`);
  check(E.editedKeys(conv.steps[1]).length === 0, 'an unedited step is marked edited');
  const m = stub.calls.length;
  await step({ kind: 'review' });
  for (const c of stub.calls.slice(m)) {
    check(last(c).startsWith('Here is how everyone responded to everyone:'), 'the edit leaked into the next step');
    check(joined(c).includes('EDITED-RECONSIDER'), 'the edited step is not in memory as it was sent');
  }
});

await test('A note goes with one step only, marked as the user\'s, and is never expanded (C9)', async () => {
  const { stub, conv, step } = room();
  await step({ kind: 'ask' });
  const n = stub.calls.length;
  await step({ kind: 'review', userNote: 'Check the cost figures {question} {note}' });
  for (const c of stub.calls.slice(n)) {
    check(last(c).endsWith('\n\nA note from the person who asked the question, for this step only: Check the cost figures {question} {note}'),
      'the note was not appended as written');
  }
  check(conv.steps[1].sent.note === E.BUILTIN.note, 'the note wording was not recorded');
  const m = stub.calls.length;
  await step({ kind: 'revise' });
  for (const c of stub.calls.slice(m)) check(!last(c).includes('Check the cost figures'), 'the note was repeated in the next step');
  const s = stub.calls.length;
  await step({ kind: 'synth', seat: 'sol', userNote: 'Lead with the cost.' });
  check(last(stub.calls[s]).endsWith('for this step only: Lead with the cost.'), 'the synthesizer did not get its note');
  await step({ kind: 'room', text: 'a follow-up', userNote: 'ignored' });
  check(!conv.steps.at(-1).userNote, 'a follow-up took a note');
});

await test('No wording change can break blindness or failure exclusion (C8)', async () => {
  // What would identify another model: its names, its vendor, or its answers (which carry its slug).
  const others = c => E.SEATS.filter(s => s.model !== c.model)
    .flatMap(s => [s.label, s.short, s.vendor, s.model.split('/')[1]]);
  const script = c => (c.model.startsWith('x-ai/') && c.perModel === 1) ? { text: 'FAILED-GROK', finish: 'length' } : defaultScript(c);
  const { stub, step, conv } = room(script);
  // Every placeholder a user could reach for, in every wording a blind model can be sent.
  const greedy = '{other answers} {who else was} {it or each of them} {room} {you} {conversation} {roster} {message} {question}';
  const instructions = { blind: greedy, ask: greedy, room_message: greedy, reply: greedy, 'restate, blind': greedy };
  await step({ kind: 'ask', instructions });
  await step({ kind: 'room', text: 'more?', instructions });
  await step({ kind: 'reply', seat: 'opus', parent: conv.steps[0].turns[0].id, text: 'why?', instructions });
  for (const c of stub.calls) {
    const t = joined(c);
    const hit = others(c).find(name => t.includes(name));
    check(!hit, `request ${c.n} to ${c.model} leaked: ${hit}`);
    check(!t.includes('one of several AI models'), `request ${c.n} carries the room prompt`);
  }
  // A cross review whose wording asks for everything still never shows the failed answer.
  const n = stub.calls.length;
  await step({ kind: 'review', instructions: { critique: greedy, reconsider: greedy } });
  for (const c of stub.calls.slice(n)) check(!joined(c).includes('FAILED-GROK'), 'a failed answer reached a request');
});

await test('Directed uses saved defaults on every step, and is unchanged without them', async () => {
  const { stub, conv } = room();
  const defaults = { blind: 'MY-BLIND {date}', synthesis: 'MY-SYNTH {conversation}' };
  await E.runDirected(conv, { key: 'k' }, 'sol', () => {}, defaults);
  check(stub.calls.slice(0, 5).every(c => c.body.messages[0].content === `MY-BLIND ${fixture.date}`), 'Ask ignored the default');
  check(stub.calls.at(-1).body.messages[0].content.startsWith('MY-SYNTH ===== ROUND: Independent'), 'synthesis ignored the default');
  check(E.editedKeys(conv.steps[0]).join() === 'blind', 'Ask not marked edited');
  const b = room();
  await E.runDirected(b.conv, { key: 'k' }, undefined, () => {}, {});
  check(JSON.stringify(b.stub.calls.map(c => c.body)) === JSON.stringify(fixture.requests.map(r => r.body)),
    'Directed with no defaults no longer matches v1');
});

await test('Dropping a placeholder is reported, not blocked (C4)', async () => {
  check(E.missingPlaceholders('critique', 'Respond to them.').join() === 'who else was,it or each of them,other answers',
    E.missingPlaceholders('critique', 'Respond to them.').join());
  check(E.missingPlaceholders('critique', E.BUILTIN.critique).length === 0, 'the built-in text reports missing placeholders');
  const { stub, step } = room();
  await step({ kind: 'ask' });
  await step({ kind: 'review', instructions: { critique: 'Respond to them.' } });
  check(last(stub.calls.at(-1)) === 'Respond to them.', 'the edited wording was not sent as written');
});

await test('What a model was sent can be shown exactly, for any finished turn (C3)', async () => {
  const { stub, conv, step } = room();
  await step({ kind: 'ask' });
  await step({ kind: 'reply', seat: 'grok', parent: conv.steps[0].turns[3].id, text: 'and?' });
  await step({ kind: 'review', userNote: 'n' });
  await step({ kind: 'synth', seat: 'gemini' });
  let i = 0;
  for (const [k, st] of conv.steps.entries()) {
    for (const t of st.turns) {
      const shown = E.sentTo(conv, k, t);
      check(JSON.stringify(shown) === JSON.stringify(stub.calls[i].body.messages), `turn ${t.id} differs from request ${i + 1}`);
      i++;
    }
  }
  check(i === stub.calls.length, 'not every request was compared');
});

await test('The download marks edited steps and shows notes, escaped', async () => {
  const { conv, step } = room();
  await step({ kind: 'ask' });
  await step({ kind: 'review', userNote: '<img src=x onerror=alert(1)>', instructions: { critique: 'X {other answers}' } });
  const html = E.transcriptHtml(conv, '');
  check(html.includes('edited instructions'), 'no edited mark');
  check(html.includes('Your note for this step') && !html.includes('<img'), 'the note is missing or unescaped');
});

console.log(results.join('\n'));
console.log(failures ? `\n${failures} FAILED` : '\nAll instruction tests passed.');
process.exit(failures ? 1 : 0);
