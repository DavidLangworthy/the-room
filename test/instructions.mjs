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
  const greedy = '{other answers} {who else was} {it or each of them} {room} {you} {conversation} {roster} {message} {question} {absent} {date} {note}';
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
  await E.runDirected(b.conv, { key: 'k' }, 'sol', () => {}, {});   // v1 has GPT write the synthesis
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
  check(last(stub.calls.at(-1)).startsWith('Respond to them.\n\n--- '), 'the edited wording, then the answers, were not sent');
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
  check(html.includes('&lt;img src=x onerror=alert(1)&gt;'), 'the note body is missing from the download');
});

/* --- added after the cross-vendor review of release 2 ---------------------------- */
const blindRequest = (c, seat) => {
  const t = joined(c);
  const others = E.SEATS.filter(s => s.id !== seat).flatMap(s => [s.label, s.short, s.vendor, s.model.split('/')[1]]);
  return c.body.messages[0].content.startsWith('Today is ') && !others.some(n => t.includes(n)) && !t.includes('one of several');
};

await test('A cross review whose wording drops {other answers} still shows them, after it, and reveals the room properly (F1, F14, R1)', async () => {
  const { stub, conv, step } = room(defaultScript, ['opus', 'sol']);
  await step({ kind: 'ask' });
  const n = stub.calls.length;
  await step({ kind: 'review', instructions: { critique: 'Check your reasoning again.' } });
  for (const c of stub.calls.slice(n)) {
    const seat = E.SEATS.find(s => s.model === c.model).id;
    const other = conv.steps[0].turns.find(t => t.seat !== seat).text.trim();
    check(c.body.messages[0].content.includes('one of several AI models'), `request ${c.n}: the room prompt does not go with the answers`);
    check(last(c) === `Check your reasoning again.\n\n--- ${E.SEATS.find(s => s.model !== c.model).label} said ---\n${other}`,
      `request ${c.n}: ${JSON.stringify(last(c))}`);
  }
  const m = stub.calls.length;
  await step({ kind: 'review' });
  for (const c of stub.calls.slice(m)) {
    for (const t of conv.steps[0].turns) check(!last(c).includes(t.text.trim()), 'an answer already shown was shown again');
  }
});
await test('The user\'s own words are always sent, whatever the wording around them (F7, F8, F20)', async () => {
  const script = c => (c.model.startsWith('google/') && c.perModel === 1) ? { status: 500 } : defaultScript(c);
  const { stub, conv, step } = room(script);
  await step({ kind: 'ask', instructions: { ask: 'Answer in French.' } });
  check(last(stub.calls[0]) === `Answer in French.\n\n${fixture.question}`, `ask: ${last(stub.calls[0])}`);
  let n = stub.calls.length;
  await step({ kind: 'room', text: 'MY-FOLLOW-UP', instructions: { room_message: 'Briefly:', 'restate, blind': 'Context:' } });
  const gem = stub.calls.slice(n).find(c => c.model.startsWith('google/'));
  check(last(gem) === `Context:\n\n${fixture.question}\n\nBriefly:\n\nMY-FOLLOW-UP`, `blind restatement lost words: ${JSON.stringify(last(gem))}`);
  await step({ kind: 'review' });
  n = stub.calls.length;
  await step({ kind: 'reply', seat: 'opus', parent: conv.steps[0].turns[0].id, text: 'MY-REPLY',
               instructions: { 'reply, room revealed': 'For you only.' } });
  check(last(stub.calls[n]) === 'For you only.\n\nMY-REPLY', `reply: ${last(stub.calls[n])}`);
  n = stub.calls.length;
  await step({ kind: 'revise', userNote: 'MY-NOTE', instructions: { note: 'One more instruction:' } });
  for (const c of stub.calls.slice(n)) check(last(c).endsWith('\n\nOne more instruction: MY-NOTE'), `note lost: ${last(c).slice(-60)}`);
});

await test('Directed: an edit for the next step goes to the first round that sends it; saved defaults to every round (F4, R2, F16)', async () => {
  const { stub, conv } = room();
  const saved = { critique: 'SAVED-C {other answers}', reconsider: 'SAVED-R {other answers}', exchange: 'SAVED-E {other answers}' };
  await E.runDirected(conv, { key: 'k' }, 'sol', () => {}, saved, { room: 'EDIT {date}' });
  const sys = i => stub.calls[i].body.messages[0].content;
  check([5, 6, 7, 8, 9].every(i => sys(i) === `EDIT ${fixture.date}`), 'Critique did not get the edit');
  check([10, 15].every(i => sys(i).startsWith('You are ')), 'a later round reused an edit meant for one step');
  check(stub.calls.slice(5, 10).every(c => last(c).startsWith('SAVED-C --- ')), 'Critique lost its saved wording');
  check(stub.calls.slice(10, 15).every(c => last(c).startsWith('SAVED-R --- ')), 'Reconsider lost its saved wording');
  check(stub.calls.slice(15, 20).every(c => last(c).startsWith('SAVED-E --- ')), 'Exchange lost its saved wording');
  // A saved Critique without the answers slot still moves the run on: the answers follow it.
  const b = room();
  await E.runDirected(b.conv, { key: 'k' }, 'sol', () => {}, { critique: 'Consider it afresh.' });
  check(b.stub.calls.slice(10, 15).every(c => last(c).startsWith('Here is how everyone responded')), 'Directed stalled on first sight');
});
await test('A first-sight Revise whose wording drops {other answers} still shows them and reveals the room properly (F14)', async () => {
  const script = c => (c.model.startsWith('openai/') && c.perModel === 2) ? { status: 502 } : defaultScript(c);
  const { stub, conv, step } = room(script, ['opus', 'sol']);
  await step({ kind: 'ask' });
  await step({ kind: 'review' });                    // GPT fails: its Revise is a first sight
  const n = stub.calls.length;
  await step({ kind: 'revise', instructions: { 'revise, first sight': 'Rewrite it.' } });
  const gpt = stub.calls.slice(n).find(c => c.model.startsWith('openai/'));
  check(gpt.body.messages[0].content.includes('one of several AI models'), 'GPT saw answers under the blind prompt');
  check(last(gpt).startsWith('Rewrite it.\n\n--- Claude (Anthropic) said ---'), JSON.stringify(last(gpt).slice(0, 80)));
  for (const t of conv.steps.slice(0, 2).flatMap(st => st.turns).filter(t => t.ok && t.seat === 'opus')) {
    check(last(gpt).includes(t.text.trim()), `GPT's first sight was missing Claude's turn ${t.id}`);
  }
  // And after a failed reveal, the model stays blind for its next message to the room.
  const m = stub.calls.length;
  const s2 = room(c => (c.model.startsWith('openai/') && c.perModel === 2) ? { status: 502 } : defaultScript(c), ['opus', 'sol']);
  await s2.step({ kind: 'ask' });
  await s2.step({ kind: 'revise', instructions: { 'revise, first sight': 'Rewrite it.' } });   // GPT's reveal fails
  await s2.step({ kind: 'room', text: 'one more question' });
  const g2 = s2.stub.calls.filter(c => c.model.startsWith('openai/')).pop();
  check(g2.body.messages[0].content.startsWith('Today is ') && last(g2) === 'one more question', 'a failed reveal still revealed the room');
  check(m >= 0, 'unused');
});

await test('Closing word is offered once a model has seen the room, and only such models take part (F11)', async () => {
  const script = c => (c.model.startsWith('openai/') && c.perModel === 2) ? { status: 502 } : defaultScript(c);
  const { stub, conv, step } = room(script, ['opus', 'sol', 'gemini']);
  await step({ kind: 'ask' });
  check(!E.choices(conv).closing, 'closing word offered before any model has seen the room');
  await step({ kind: 'review' });                    // GPT fails: it has not seen the room
  await step({ kind: 'room', text: 'one more thing' });
  check(E.choices(conv).closing, 'closing word not offered once models have seen the room');
  const n = stub.calls.length;
  await step({ kind: 'review', instruction: 'exchange', revealedOnly: true, name: 'Closing word' });
  const calls = stub.calls.slice(n);
  check(calls.length === 2 && calls.every(c => last(c).startsWith('Here is the last round:')),
    `closing word went to ${calls.map(c => c.model).join(', ')}`);
});

await test('Directed\'s Exchange round still includes a model that is catching up, as v1 does (finding 6)', async () => {
  const script = c => (c.model.startsWith('google/') && (c.perModel === 2 || c.perModel === 3)) ? { status: 502 } : defaultScript(c);
  const { stub, conv } = room(script);
  await E.runDirected(conv, { key: 'k' }, 'sol');
  const exchange = conv.steps.find(s => s.name === 'Exchange');
  check(exchange.turns.some(t => t.seat === 'gemini'), 'Gemini was left out of Exchange');
  check(stub.calls.length === 21, `${stub.calls.length} requests, v1 makes 21`);
});

await test('A note is always its own paragraph; a synthesis always carries the question and the conversation (N1, N5)', async () => {
  const { stub, conv, step } = room();
  await step({ kind: 'ask' });
  await step({ kind: 'review', userNote: 'NOTE-BODY', instructions: { critique: 'Reassess. {other answers}', note: '{note}' } });
  check(last(stub.calls.at(-1)).endsWith('\n\nA note from the person who asked the question, for this step only: NOTE-BODY'),
    'a bare {note} lost its label, or ran into the instruction');
  await step({ kind: 'synth', seat: 'sol', instructions: { synthesis: 'Read it all.' } });
  const s = last(stub.calls.at(-1));
  check(s.startsWith('Read it all.') && s.includes(`The question was: ${fixture.question}`) &&
        s.includes(conv.steps[0].turns[0].text.trim()), 'the synthesis lost the question or the conversation');
});
await test('The download marks exactly the edited steps, replies and failed syntheses included, with notes escaped (F2, F3, F15)', async () => {
  const script = c => (c.body.messages.length === 1 && c.model.startsWith('openai/')) ? { status: 500 } : defaultScript(c);
  const { conv, step } = room(script);
  await step({ kind: 'ask' });
  await step({ kind: 'reply', seat: 'grok', parent: conv.steps[0].turns[3].id, text: 'q', instructions: { blind: 'B {date}' } });
  await step({ kind: 'review' });
  await step({ kind: 'synth', seat: 'sol', userNote: 'Check <the> totals', instructions: { synthesis: 'S {conversation}' } });
  check(!conv.steps[3].turns[0].ok, 'the synthesis was meant to fail');
  const html = E.transcriptHtml(conv, '');
  check((html.match(/class="edited"/g) || []).length === 2, `${(html.match(/class="edited"/g) || []).length} edited marks, expected 2`);
  check(html.includes('You, to Grok alone <span class="edited">'), 'the edited reply is not marked');
  check(html.includes('Check &lt;the&gt; totals'), 'the failed synthesis lost its note, or it is unescaped');
  const synthBox = html.slice(html.lastIndexOf('<div class="synth">'));
  check(synthBox.includes('<span class="edited">'), 'the failed synthesis is not the step marked edited');
  check(html.includes('<h3 class="round-name">Ask</h3><span class="round-rule">'), 'the unedited Ask header is marked edited');
});

console.log(results.join('\n'));
console.log(failures ? `\n${failures} FAILED` : '\nAll instruction tests passed.');
process.exit(failures ? 1 : 0);
