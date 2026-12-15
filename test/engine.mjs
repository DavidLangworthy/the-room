/* The v2 engine, driven with a stubbed OpenRouter. Every assertion is about what was
 * actually sent: the request bodies the stub received.
 *   node test/engine.mjs
 */
import { createRequire } from 'module';
import { readFileSync } from 'fs';
import { makeStub, defaultScript } from './lib/stub.mjs';

const E = createRequire(import.meta.url)(process.env.ENGINE || '../site/v2/engine.js');
const fixture = JSON.parse(readFileSync(new URL('./fixtures/deliberate-v1.json', import.meta.url), 'utf8'));
const ALL = E.SEATS.map(s => s.id);
const DATE = fixture.date;
const Q = fixture.question;

let failures = 0;
const results = [];
async function test(name, fn) {
  try { await fn(); results.push(`PASS  ${name}`); }
  catch (e) { failures++; results.push(`FAIL  ${name}\n        ${String(e.message).split('\n').join('\n        ')}`); }
}
function check(cond, msg) { if (!cond) throw new Error(msg); }

/** A conversation wired to a fresh stub. */
function room(script, team = ALL, mode = 'converse') {
  const stub = makeStub(script);
  globalThis.fetch = stub.fetch;
  const conv = E.newConversation({ question: Q, team, date: DATE, mode });
  const hooks = { key: 'sk-test' };
  const step = spec => E.runStep(conv, spec, hooks);
  return { stub, conv, hooks, step };
}
const joined = call => call.body.messages.map(m => m.content).join('\n');
const slug = id => E.SEAT[id].model.split('/')[1];
const seatOf = call => E.SEATS.find(s => s.model === call.model).id;
const NAMES = id => [E.SEAT[id].label, E.SEAT[id].short, E.SEAT[id].vendor, slug(id)];

/* 1. Directed sends exactly what v1's Deliberate sent ---------------------------- */
await test('Directed sends what v1 Deliberate sends (21 requests, all bodies equal)', async () => {
  const { stub, conv, hooks } = room(defaultScript, ALL, 'directed');
  // v1 has GPT write the synthesis; release 5 makes Claude the default, so name GPT here.
  const outcome = await E.runDirected(conv, hooks, 'sol');
  check(outcome === 'done', `outcome ${outcome}`);
  const got = stub.calls.map(c => ({ url: c.url, auth: c.auth, body: c.body }));
  check(got.length === fixture.requests.length, `${got.length} requests, fixture has ${fixture.requests.length}`);
  got.forEach((g, i) => {
    const a = JSON.stringify(g), b = JSON.stringify(fixture.requests[i]);
    if (a !== b) {
      let j = 0; while (a[j] === b[j]) j++;
      throw new Error(`request ${i} (${g.body.model}) differs at ${j}:\n  v2 ${a.slice(j - 30, j + 60)}\n  v1 ${b.slice(j - 30, j + 60)}`);
    }
  });
});

/* 2. Blindness (A6, B5) ------------------------------------------------------------ */
await test('Before any cross review, nothing sent names, quotes or implies another model', async () => {
  // Gemini fails Ask, so the follow-up has to restate the question to it — blind.
  const { stub, conv, step } = room(c => (c.model.startsWith('google/') && c.perModel === 1) ? { status: 502 } : defaultScript(c));
  await step({ kind: 'ask' });
  await step({ kind: 'room', text: 'Does the answer change for a city of 40,000?' });
  const ask = conv.steps[0];
  await step({ kind: 'reply', seat: 'opus', parent: ask.turns[0].id, text: 'Why that battery figure?' });
  await step({ kind: 'reply', seat: 'opus', parent: ask.turns[0].id, text: 'And the depot cost?' });
  await step({ kind: 'reply', seat: 'meta', parent: ask.turns[4].id, text: 'Say more.' });
  const before = stub.calls.length;
  check(before === 5 + 5 + 3, `${before} requests before the review`);
  for (const c of stub.calls) {
    const me = seatOf(c), text = joined(c);
    for (const other of ALL.filter(x => x !== me)) {
      for (const n of NAMES(other)) check(!text.includes(n), `request ${c.n} to ${me} contains "${n}"`);
    }
    for (const tell of ['one of several AI models', 'Something you were not told', 'Said to the whole room',
                        'Said to you alone', 'The person who asked the question', 'room']) {
      check(!text.includes(tell), `request ${c.n} to ${me} contains "${tell}"`);
    }
    check(c.body.messages[0].content.startsWith('Today is '), `request ${c.n} system prompt is not the blind one`);
  }
  const gemFollow = stub.calls.find(c => seatOf(c) === 'gemini' && c.perModel === 2);
  check(gemFollow.body.messages.at(-1).content === `The question was: ${Q}\n\nDoes the answer change for a city of 40,000?`,
    'a model that missed Ask was not given the question, blind, with the follow-up');
  // The thread is part of opus's own memory: its second reply carries the first.
  const opusLast = stub.calls.filter(c => seatOf(c) === 'opus').pop();
  check(joined(opusLast).includes('Why that battery figure?'), 'opus lost its own thread');
  // ...and a cross review then reveals the room to everyone, exactly once.
  await step({ kind: 'review' });
  const review = stub.calls.slice(before);
  check(review.length === 5, `${review.length} reviewers`);
  for (const c of review) {
    check(c.body.messages[0].content.includes('one of several AI models'), `review request ${c.n} still blind`);
    check(joined(c).split('Something you were not told').length === 2, `review request ${c.n} reveals more or less than once`);
  }
});

/* 3. Failure exclusion (A7) -------------------------------------------------------- */
await test('A failed answer and a cut-off answer never reach anyone, synthesis included', async () => {
  const MARK = 'CUT-OFF-HALF-THOUGHT';
  const script = c => {
    if (c.model.startsWith('google/') && c.perModel === 1) return { status: 502 };
    if (c.model.startsWith('x-ai/') && c.perModel === 1) return { text: `${MARK} and then the stream stops`, finish: 'length' };
    if (c.model.startsWith('meta/') && c.perModel === 2) return { text: `PARTIAL-MUSE ${MARK}`, finish: 'length' };
    return defaultScript(c);
  };
  const { stub, conv, step } = room(script);
  await step({ kind: 'ask' });
  check(conv.steps[0].turns.filter(t => !t.ok).length === 2, 'expected two failed turns in Ask');
  const after = stub.calls.length;
  await step({ kind: 'review' });
  await step({ kind: 'revise' });
  await step({ kind: 'room', text: 'Anything else?' });
  await step({ kind: 'review' });
  await step({ kind: 'synth', seat: 'sol' });
  for (const c of stub.calls.slice(after)) {
    check(!joined(c).includes(MARK), `request ${c.n} to ${seatOf(c)} contains a failed answer`);
    check(!joined(c).includes('PARTIAL-MUSE'), `request ${c.n} to ${seatOf(c)} contains a cut-off answer`);
  }
});

/* 4. Catch-up ---------------------------------------------------------------------- */
await test('A model that failed steps is shown what it missed at its next cross review, once', async () => {
  const script = c => (c.model.startsWith('google/') && c.perModel <= 2) ? { status: 503 } : defaultScript(c);
  const { stub, conv, step } = room(script);
  await step({ kind: 'ask' });                      // gemini fails (call 1)
  await step({ kind: 'review' });                   // gemini fails again (call 2)
  const mark = stub.calls.length;
  await step({ kind: 'review' });                   // gemini succeeds: catch-up
  const gem = stub.calls.slice(mark).find(c => seatOf(c) === 'gemini');
  check(gem, 'gemini was not asked');
  const g = joined(gem);
  check(g.startsWith(gem.body.messages[0].content), 'shape');
  check(g.includes(`The question put to the room was: ${Q}`), 'question not restated for a model that never saw it');
  for (const other of ['opus', 'sol', 'grok', 'meta']) {
    for (const t of conv.steps.slice(0, 2).flatMap(s => s.turns).filter(t => t.seat === other && t.ok)) {
      const n = g.split(t.text.trim()).length - 1;
      check(n === 1, `${other}'s turn ${t.id} appears ${n} times in gemini's catch-up`);
    }
  }
  check(gem.body.messages[0].content.includes('one of several AI models'), 'catch-up is a reveal, so the room prompt applies');
  check(g.includes('Something you were not told'), 'gemini was never told about the room');
  // The next cross review shows gemini only the newest answers.
  const mark2 = stub.calls.length;
  await step({ kind: 'review' });
  const gem2 = stub.calls.slice(mark2).find(c => seatOf(c) === 'gemini');
  const last = gem2.body.messages[gem2.body.messages.length - 1].content;
  for (const t of conv.steps.slice(0, 2).flatMap(s => s.turns).filter(t => t.ok && t.seat !== 'gemini')) {
    check(!last.includes(t.text.trim()), `turn ${t.id} shown to gemini a second time`);
  }
  check(!last.includes('Something you were not told'), 'gemini was told about the room twice');
});

await test('No turn is ever placed in one model\'s messages twice', async () => {
  const script = c => (c.model.startsWith('x-ai/') && [1, 3].includes(c.perModel)) ? { status: 500 } : defaultScript(c);
  const { stub, conv, step } = room(script);
  await step({ kind: 'ask' });
  await step({ kind: 'room', text: 'What about winter range?' });
  await step({ kind: 'reply', seat: 'sol', parent: conv.steps[0].turns[1].id, text: 'Source for that?' });
  await step({ kind: 'review' });
  await step({ kind: 'revise' });
  await step({ kind: 'review', instruction: 'exchange' });
  const texts = conv.steps.flatMap(s => s.turns).filter(t => t.ok).map(t => t.text.trim());
  for (const c of stub.calls) {
    const all = joined(c);
    for (const t of texts) {
      const n = all.split(t).length - 1;
      check(n <= 1, `request ${c.n} to ${seatOf(c)} carries one answer ${n} times`);
    }
  }
});

await test('A message no model received is not part of the conversation: nobody is shown it, the synthesizer skips it', async () => {
  // A follow-up that every model fails, and a reply its model fails. Neither was received.
  const script = c => (c.body.messages.at(-1).content.includes('NEVER-RECEIVED')) ? { status: 500 } : defaultScript(c);
  const { stub, conv, step } = room(script, ['opus', 'sol']);
  await step({ kind: 'ask' });
  await step({ kind: 'room', text: 'NEVER-RECEIVED to the room' });
  await step({ kind: 'reply', seat: 'sol', parent: conv.steps[0].turns[1].id, text: 'NEVER-RECEIVED by GPT' });
  const n = stub.calls.length;
  await step({ kind: 'review' });
  await step({ kind: 'synth', seat: 'sol' });
  for (const c of stub.calls.slice(n)) check(!joined(c).includes('NEVER-RECEIVED'), `request ${c.n} carries a message no model received`);
  // A follow-up that one model did receive is said, and the other catches up on it.
  const script2 = c => (c.model.startsWith('openai/') && c.body.messages.at(-1).content === 'HALF-RECEIVED') ? { status: 500 } : defaultScript(c);
  const b = room(script2, ['opus', 'sol']);
  await b.step({ kind: 'ask' });
  await b.step({ kind: 'room', text: 'HALF-RECEIVED' });
  const m = b.stub.calls.length;
  await b.step({ kind: 'review' });
  const gpt = b.stub.calls.slice(m).find(c => seatOf(c) === 'sol');
  check(gpt.body.messages.at(-1).content.includes('to the whole room ---\nHALF-RECEIVED'), 'GPT did not catch up on a message Claude received');
});

await test('A message a model began to answer was received, even if the answer was cut off (finding 4)', async () => {
  const script = c => (c.body.messages.at(-1).content === 'FIX-TO-2024') ? { text: 'Starting to fix', finish: 'length' } : defaultScript(c);
  const { stub, conv, step } = room(script, ['opus', 'sol']);
  await step({ kind: 'ask' });
  await step({ kind: 'reply', seat: 'opus', parent: conv.steps[0].turns[0].id, text: 'FIX-TO-2024' });
  check(!conv.steps[1].turns[0].ok, 'setup: the reply should be cut off');
  const n = stub.calls.length;
  await step({ kind: 'review' });
  await step({ kind: 'synth', seat: 'sol' });
  const gpt = stub.calls.slice(n).find(c => seatOf(c) === 'sol' && c.body.messages.length > 1);
  check(joined(gpt).includes('FIX-TO-2024'), 'GPT was not shown a correction Claude received');
  check(!joined(gpt).includes('Starting to fix'), 'the cut-off answer reached GPT');
  check(joined(stub.calls.at(-1)).includes('FIX-TO-2024'), 'the synthesizer did not read the correction');
});

await test('A message OpenRouter reports processing (200 with usage) counts as received, even with no text', async () => {
  const script = c => c.body.messages.at(-1).content === 'BILLED-NO-TEXT' ? { text: '', usage: { prompt_tokens: 900, total_tokens: 900, cost: 0.01 } } : defaultScript(c);
  const { conv, step } = room(script, ['opus', 'sol']);
  await step({ kind: 'ask' });
  const st = await step({ kind: 'room', text: 'BILLED-NO-TEXT' });
  check(st.turns.every(t => !t.ok) && E.received(st), 'a processed message was treated as never received');
});

await test('A damaged event in the answer stream makes the answer a failure', async () => {
  const enc = new TextEncoder();
  globalThis.fetch = async () => new Response(new ReadableStream({ start(ctl) {
    ctl.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"First half. "}}]}\n\n'));
    ctl.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"second half lost\n\n'));
    ctl.enqueue(enc.encode('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'));
    ctl.close();
  } }), { status: 200 });
  const { text, meta } = await E.streamOne('x/y', [], () => {}, undefined, 'k');
  check(text === 'First half. ' && !meta.ok && /damaged/.test(meta.error), JSON.stringify(meta));
});

await test('Revise asks every seated model, even one with nothing new to read', async () => {
  const script = c => (!c.model.startsWith('anthropic/') && c.perModel === 2) ? { status: 500 } : defaultScript(c);
  const { stub, conv, step } = room(script);
  await step({ kind: 'ask' });
  await step({ kind: 'review' });                 // only Claude succeeds
  check(E.choices(conv).revise, 'Revise not offered');
  const n = stub.calls.length;
  await step({ kind: 'revise' });
  const calls = stub.calls.slice(n);
  check(calls.length === 5, `${calls.length} models asked to revise`);
  const claude = calls.find(c => seatOf(c) === 'opus');
  check(claude.body.messages.at(-1).content === E.BUILTIN['revise, nothing new'],
    'Claude, with nothing new to read, was not just asked to rewrite');
  // GPT's cross review failed, so it has not seen the room: Revise is its first sight.
  const gpt = calls.find(c => seatOf(c) === 'sol');
  const g = gpt.body.messages.at(-1).content;
  check(g.startsWith('Something you were not told'), 'GPT was not told about the room at its first sight of it');
  check(g.includes(conv.steps[1].turns.find(t => t.seat === 'opus').text.trim()), 'GPT was not shown the review it missed');
});

/* 5. Replies (B1–B5) --------------------------------------------------------------- */
await test('A reply calls one model; the others read the thread at the next cross review; so does the synthesizer', async () => {
  const { stub, conv, step } = room();
  await step({ kind: 'ask' });
  const n0 = stub.calls.length;
  await step({ kind: 'reply', seat: 'grok', parent: conv.steps[0].turns[3].id, text: 'THREAD-QUESTION for grok' });
  const r = stub.calls.slice(n0);
  check(r.length === 1 && seatOf(r[0]) === 'grok', 'a reply called more than its one model');
  check(r[0].body.messages.at(-1).content === 'THREAD-QUESTION for grok', 'a reply before the reveal is not sent as typed');
  const grokReply = conv.steps[1].turns[0].text.trim();
  const n1 = stub.calls.length;
  await step({ kind: 'review' });
  for (const c of stub.calls.slice(n1)) {
    const text = c.body.messages.at(-1).content;
    if (seatOf(c) === 'grok') {
      check(!text.includes('THREAD-QUESTION'), 'grok was shown its own thread as news');
    } else {
      check(text.includes('--- The person who asked the question said, to Grok (xAI) alone ---\nTHREAD-QUESTION for grok'),
        `${seatOf(c)} did not read the thread question`);
      check(text.includes(grokReply), `${seatOf(c)} did not read grok's reply`);
    }
  }
  // After the reveal a reply is labelled as said to that model alone.
  const n2 = stub.calls.length;
  await step({ kind: 'reply', seat: 'grok', parent: conv.steps[0].turns[3].id, text: 'Second thought?' });
  check(stub.calls[n2].body.messages.at(-1).content === 'Said to you alone, not to the whole room:\n\nSecond thought?',
    'a reply after the reveal is not labelled');
  const n3 = stub.calls.length;
  await step({ kind: 'synth', seat: 'sol' });
  const s = joined(stub.calls[n3]);
  check(s.includes('THREAD-QUESTION for grok') && s.includes(grokReply), 'the synthesizer did not read the thread');
});

/* 6. Synthesis --------------------------------------------------------------------- */
await test('Synthesis: no memory of its own, the whole record, the chosen model, not fed forward', async () => {
  const script = c => c.n === 18 ? { text: 'FIRST-SYNTHESIS-TEXT\nCONFIDENCE: 0.6' } : defaultScript(c);
  const { stub, conv, step } = room(script);
  await step({ kind: 'ask' });
  await step({ kind: 'room', text: 'ROOM-MESSAGE' });
  await step({ kind: 'reply', seat: 'meta', parent: conv.steps[0].turns[4].id, text: 'REPLY-MESSAGE' });
  check(stub.calls.length === 11, `${stub.calls.length}`);
  await step({ kind: 'review' });                        // calls 12-16
  await step({ kind: 'synth', seat: 'gemini' });         // call 17
  const s1 = stub.calls[16];
  check(s1.model === E.SEAT.gemini.model, `synthesized by ${s1.model}`);
  check(s1.body.messages.length === 1 && s1.body.messages[0].role === 'user', 'synthesizer carried context of its own');
  const text = s1.body.messages[0].content;
  for (const t of conv.steps.slice(0, 4).flatMap(st => st.turns)) check(text.includes(t.text.trim()), `synthesis missed ${t.id}`);
  check(text.includes('ROOM-MESSAGE') && text.includes('REPLY-MESSAGE'), 'synthesis missed the user messages');
  await step({ kind: 'synth', seat: 'sol' });            // call 18 answers FIRST-SYNTHESIS-TEXT
  check(conv.steps.at(-1).turns[0].text.startsWith('FIRST-SYNTHESIS-TEXT'), 'script');
  const n = stub.calls.length;
  await step({ kind: 'revise' });
  await step({ kind: 'synth', seat: 'sol' });
  for (const c of stub.calls.slice(n)) check(!joined(c).includes('FIRST-SYNTHESIS-TEXT'), `request ${c.n} carries an earlier synthesis`);
  // A synthesis by a seated model is not that model's turn in the conversation.
  const solRevise = stub.calls.slice(n).find(c => seatOf(c) === 'sol' && c.body.messages.length > 1);
  check(solRevise && !joined(solRevise).includes('Write the strongest combined answer'), 'GPT remembers writing a synthesis');
});

/* Stop (A8) ------------------------------------------------------------------------ */
await test('Stop keeps finished answers; the answer in flight fails and is never shown', async () => {
  // Muse has streamed some words when Stop is pressed.
  const PART = 'MUSE-PARTIAL-WORDS';
  const script = c => (c.model.startsWith('meta/') && c.perModel === 1) ? { partial: PART } : defaultScript(c);
  const stub = makeStub(script);
  globalThis.fetch = stub.fetch;
  const conv = E.newConversation({ question: Q, team: ALL, date: DATE });
  const ctl = new AbortController();
  let done = 0;
  const hooks = { key: 'k', signal: ctl.signal, onTurnDone: () => { if (++done === 4) ctl.abort(); } };
  const st = await E.runStep(conv, { kind: 'ask' }, hooks);
  check(st.stopped, 'step not marked stopped');
  check(st.turns.filter(t => t.ok).length === 4, 'finished answers were not kept');
  const muse = st.turns.find(t => t.seat === 'meta');
  check(!muse.ok && muse.meta.aborted && muse.text === PART, 'the answer in flight is not a stopped partial failure');
  const n = stub.calls.length;
  await E.runStep(conv, { kind: 'review' }, { key: 'k' });
  await E.runStep(conv, { kind: 'synth', seat: 'sol' }, { key: 'k' });
  const after = stub.calls.slice(n);
  const museNext = after.find(c => seatOf(c) === 'meta');
  check(museNext, 'muse was left out of the cross review after Stop');
  check(museNext.body.messages.length === 2, 'muse carries a stopped turn in memory');
  for (const c of after) check(!joined(c).includes(PART), `request ${c.n} to ${seatOf(c)} carries the stopped partial answer`);
});

/* Failure detection (A7) ---------------------------------------------------------- */
await test('An answer that ends with a provider error or a content filter is a failure', async () => {
  const script = c => {
    if (c.model.startsWith('x-ai/') && c.perModel === 1) return { text: 'GROK-ERROR-PARTIAL then', finish: 'error' };
    if (c.model.startsWith('meta/') && c.perModel === 1) return { text: 'MUSE-FILTERED-PARTIAL then', finish: 'content_filter' };
    return defaultScript(c);
  };
  const { stub, conv, step } = room(script);
  await step({ kind: 'ask' });
  check(conv.steps[0].turns.filter(t => !t.ok).map(t => t.seat).join() === 'grok,meta', 'they counted as answers');
  const n = stub.calls.length;
  await step({ kind: 'review' });
  await step({ kind: 'synth', seat: 'sol' });
  for (const c of stub.calls.slice(n)) {
    check(!/GROK-ERROR-PARTIAL|MUSE-FILTERED-PARTIAL/.test(joined(c)), `request ${c.n} carries a failed partial answer`);
  }
});

/* The record keeps what was sent ---------------------------------------------------- */
await test('Each step records the wording it sent; a later change to the built-in text does not rewrite it', async () => {
  const { conv, step } = room();
  await step({ kind: 'ask' });
  await step({ kind: 'review' });
  const review = conv.steps[1];
  check(review.sent.critique === E.BUILTIN.critique && review.sent.room === E.BUILTIN.room, 'the review did not record its wording');
  check(conv.steps[0].sent.blind === E.BUILTIN.blind, 'Ask did not record its system prompt');
  const t = review.turns[0];
  const before = E.contentFor(conv, 1, t);
  const saved = JSON.parse(JSON.stringify(conv));
  const old = E.BUILTIN.critique;
  E.BUILTIN.critique = 'CHANGED WORDING {other answers}';
  try {
    check(E.contentFor(saved, 1, saved.steps[1].turns[0]) === before, 'a reread record used the changed wording');
  } finally { E.BUILTIN.critique = old; }
  check(E.editedKeys(review).length === 0, 'built-in wording reported as edited');
});

/* What reaches the download ----------------------------------------------------------- */
await test('The download survives odd metadata and shows the user\'s words exactly', async () => {
  const script = c => {
    if (c.model.startsWith('x-ai/')) return { status: 503, codeOnly: true };     // error code, no message
    if (c.model.startsWith('meta/')) return { text: 'ok\n', usage: { total_tokens: '1200', cost: '<b>9</b>' } };
    if (c.model.startsWith('openai/') && c.body.messages.length === 1) {
      return { text: 'Claude wrote CONFIDENCE: 0.2. I disagree.\nCONFIDENCE: 0.9' };
    }
    return defaultScript(c);
  };
  const { conv, step } = room(script, ALL, 'directed');
  await step({ kind: 'ask', name: 'Independent' });
  await step({ kind: 'room', text: 'Please keep **both** [A](B) as typed' });
  await step({ kind: 'synth', seat: 'sol' });
  await step({ kind: 'room', text: 'After the synthesis' });
  const { tot } = E.ledger(conv);
  check(typeof tot.tokens === 'number' && typeof tot.cost === 'number', 'usage strings were added up');
  const html = E.transcriptHtml(conv, '');
  check(html.includes('Please keep **both** [A](B) as typed'), 'the follow-up was reformatted in the download');
  check(!html.includes('<b>9</b>'), 'usage metadata reached the download unescaped');
  check(!html.includes('argued'), 'the download claims the models argued when no cross review ran');
  check(html.includes('<span class="round-num">03</span>') && !html.includes('<span class="round-num">04</span>'),
    'steps are numbered differently from the page');
  const { clean, confidence } = E.splitConfidence(conv.steps[2].turns[0].text);
  check(confidence === 0.9 && clean.includes('CONFIDENCE: 0.2'), `confidence ${confidence}: not the final line`);
});

/* The record is the only state ------------------------------------------------------ */
await test('A conversation rebuilt from its JSON sends exactly the same next requests', async () => {
  const script = c => (c.model.startsWith('google/') && c.perModel === 1) ? { status: 500 } : defaultScript(c);
  const a = room(script);
  await a.step({ kind: 'ask' });
  await a.step({ kind: 'reply', seat: 'opus', parent: a.conv.steps[0].turns[0].id, text: 'More?' });
  await a.step({ kind: 'review' });
  const copy = JSON.parse(JSON.stringify(a.conv));
  check(copy.format === E.FORMAT, 'no format number');
  const plan1 = E.planStep(structuredClone(a.conv), { kind: 'revise' });
  const plan2 = E.planStep(structuredClone(copy), { kind: 'revise' });
  check(JSON.stringify(plan1.sends) === JSON.stringify(plan2.sends), 'plans differ');
  for (const s of plan1.sends) {
    const c1 = structuredClone(a.conv); c1.steps.push(plan1.step);
    const c2 = structuredClone(copy); c2.steps.push(plan2.step);
    const m1 = E.messagesFor(c1, c1.steps.length - 1, s.seat, s.frame);
    const m2 = E.messagesFor(c2, c2.steps.length - 1, s.seat, s.frame);
    check(JSON.stringify(m1) === JSON.stringify(m2), `messages for ${s.seat} differ`);
  }
});

/* The next step bar --------------------------------------------------------------- */
await test('The highlighted step follows Ask, Cross review, Revise, Synthesize', async () => {
  const { conv, step } = room();
  const h = () => E.choices(conv).highlight;
  await step({ kind: 'ask' });                 check(h() === 'review', `after ask: ${h()}`);
  await step({ kind: 'reply', seat: 'sol', parent: conv.steps[0].turns[1].id, text: 'x' });
  check(h() === 'review', `a reply moved the highlight: ${h()}`);
  await step({ kind: 'review' });              check(h() === 'revise', `after review: ${h()}`);
  await step({ kind: 'revise' });              check(h() === 'synth', `after revise: ${h()}`);
  await step({ kind: 'synth', seat: 'sol' });  check(h() === null, `after synth: ${h()}`);
  await step({ kind: 'room', text: 'y' });     check(h() === 'review', `after a follow-up: ${h()}`);
});

await test('With one model answering, only Synthesize is offered', async () => {
  const script = c => c.model.startsWith('openai/') ? defaultScript(c) : { status: 500 };
  const { conv, step } = room(script);
  await step({ kind: 'ask' });
  const ch = E.choices(conv);
  check(!ch.review && !ch.revise && ch.synth && ch.highlight === 'synth', JSON.stringify(ch));
});

await test('Directed with everyone failing stops without a synthesis', async () => {
  const { stub, conv, hooks } = room(() => ({ status: 500 }), ALL, 'directed');
  const out = await E.runDirected(conv, hooks, 'sol');
  check(out === 'failed', out);
  check(stub.calls.length === 5 && !conv.steps.some(s => s.kind === 'synth'), 'it synthesized nothing');
});

await test('The download contains no script and escapes what models and the user wrote', async () => {
  const evil = '<script>alert(1)</script><img src=x onerror=alert(2)>';
  const { conv, step } = room(c => ({ text: evil + ' [x](javascript:alert(3))' }));
  await step({ kind: 'ask' });
  await step({ kind: 'reply', seat: 'opus', parent: conv.steps[0].turns[0].id, text: evil });
  await step({ kind: 'synth', seat: 'sol' });
  conv.question = evil;
  const html = E.transcriptHtml(conv, '');
  check(!/<script/i.test(html), 'a script tag reached the download');
  check(!/<img/i.test(html), 'an img tag reached the download');
  check(!/href="javascript:/i.test(html), 'a javascript: link reached the download');
  check(html.includes("default-src 'none'"), 'the download lost its own policy');
});

await test('The download claims an argument only when one produced answers, and never that failed models answered', async () => {
  const fail = c => (c.perModel === 2 ? { status: 503 } : defaultScript(c));
  const a = room(fail, ['opus', 'sol', 'gemini'], 'directed');
  await E.runDirected(a.conv, a.hooks, 'sol');                 // every Critique fails: straight to synthesis
  const h1 = E.transcriptHtml(a.conv, '');
  check(!h1.includes('argued'), 'a run whose every cross review failed claims an argument');
  const b = room(() => ({ status: 503 }));
  await b.step({ kind: 'ask' });
  const h2 = E.transcriptHtml(b.conv, '');
  check(!h2.includes('answered alone'), 'a run where nobody answered says each model answered');
  const c = room(defaultScript, ALL, 'directed');
  await E.runDirected(c.conv, c.hooks, 'sol');
  check(E.transcriptHtml(c.conv, '').includes('round after round'), 'a full Directed run lost its description');
});

console.log(results.join('\n'));
console.log(failures ? `\n${failures} FAILED` : '\nAll engine tests passed.');
process.exit(failures ? 1 : 0);
