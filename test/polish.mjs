/* Release 4: try again on one model, and cost estimates.
 *   node test/polish.mjs
 */
import { createRequire } from 'module';
import { readFileSync } from 'fs';
import { makeStub, defaultScript } from './lib/stub.mjs';

const require = createRequire(import.meta.url);
const E = require(process.env.ENGINE || '../site/v2/engine.js');
const H = require('../site/v2/history.js');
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
const joined = c => c.body.messages.map(m => m.content).join('\n');

await test('Try again sends a failed model exactly what it was sent, and its answer takes the failed one\'s place', async () => {
  const script = c => (c.model.startsWith('google/') && c.perModel === 1)
    ? { text: 'CUT-OFF', finish: 'length', usage: { total_tokens: 500, cost: 0.02 } } : defaultScript(c);
  const { stub, conv, step } = room(script);
  await step({ kind: 'ask' });
  const failed = conv.steps[0].turns.find(t => t.seat === 'gemini');
  check(!failed.ok, 'setup');
  const first = stub.calls.find(c => c.model.startsWith('google/'));
  const before = E.ledger(conv).tot.cost;
  await E.retryTurn(conv, 0, failed.id, { key: 'k' });
  const again = stub.calls.at(-1);
  check(JSON.stringify(again.body.messages) === JSON.stringify(first.body.messages), 'the retry sent something different');
  check(failed.ok && failed.text.includes('gemini-4-carbon speaking'), 'the retried answer did not take the place');
  check(Math.abs(E.ledger(conv).tot.cost - (before + 0.01)) < 1e-9, `ledger lost the failed attempt: ${E.ledger(conv).tot.cost}`);
  const n = stub.calls.length;
  await step({ kind: 'review' });
  const claude = stub.calls.slice(n).find(c => c.model.startsWith('anthropic/'));
  check(joined(claude).includes(failed.text.trim()) && !joined(claude).includes('CUT-OFF'), 'the others were not shown the retried answer');
  let refused = '';
  try { await E.retryTurn(conv, 0, failed.id, { key: 'k' }); } catch (e) { refused = e.message; }
  check(/failed answer|latest step/.test(refused), 'an earlier step could be retried');
});

await test('A follow-up nobody received becomes part of the conversation once a retry answers it', async () => {
  const script = c => (c.body.messages.at(-1).content === 'LATE' && c.perModel <= 2) ? { status: 500 } : defaultScript(c);
  const { stub, conv, step } = room(script, ['opus', 'sol']);
  await step({ kind: 'ask' });
  await step({ kind: 'room', text: 'LATE' });
  check(!E.itemsBefore(conv, 2).some(it => it.kind === 'room'), 'a message nobody received counted as said');
  const t = conv.steps[1].turns[0];
  await E.retryTurn(conv, 1, t.id, { key: 'k' });
  check(t.ok && E.itemsBefore(conv, 2).some(it => it.kind === 'room'), 'the answered message did not count');
  const n = stub.calls.length;
  await step({ kind: 'review' });
  const gpt = stub.calls.slice(n).find(c => c.model.startsWith('openai/'));
  check(joined(gpt).includes('to the whole room ---\nLATE'), 'GPT did not catch up on it');
});

await test('A retried turn keeps its failed attempts through save and reopen', async () => {
  const script = c => (c.model.startsWith('x-ai/') && c.perModel === 1) ? { status: 503 } : defaultScript(c);
  const { conv, step } = room(script);
  await step({ kind: 'ask' });
  const t = conv.steps[0].turns.find(x => x.seat === 'grok');
  await E.retryTurn(conv, 0, t.id, { key: 'k' });
  const back = H.sanitizeConversation(JSON.parse(JSON.stringify(conv)), E);
  check(back.steps[0].turns.find(x => x.seat === 'grok').attempts.length === 1, 'attempts lost on reopen');
  check(E.ledger(back).tot.cost === E.ledger(conv).tot.cost, 'the reopened ledger differs');
});

await test('The estimate is worked out from what each model has cost so far, and changes nothing', async () => {
  const { conv, step } = room();
  check(E.estimate(conv, { kind: 'ask' }).priced === 0, 'an estimate with no history');
  await step({ kind: 'ask' });
  const snapshot = JSON.stringify(conv);
  const r = E.estimate(conv, { kind: 'review' });
  check(JSON.stringify(conv) === snapshot, 'estimating changed the conversation');
  check(r.models === 5 && r.priced === 5 && r.usd > 0, JSON.stringify(r));
  // The stub bills 0.01 for 1200 tokens and answers 200 tokens: a cross review re-reads
  // the others, so it must cost more than an answer's share and less than ten times it.
  const per = r.usd / r.models;
  check(per > 0.0017 && per < 0.1, `per-model estimate ${per}`);
  const s = E.estimate(conv, { kind: 'synth', seat: 'sol' });
  check(s.models === 1 && s.priced === 1, JSON.stringify(s));
});

await test('The estimate counts what web search adds to every prompt, learned from each model\'s own usage', async () => {
  // Each request costs 20,000 prompt tokens beyond the page's text (search results).
  const script = c => {
    const chars = c.body.messages.reduce((n, m) => n + m.content.length, 0);
    return { text: `${c.model} says ${c.perModel}\n`, usage: { prompt_tokens: Math.round(chars / 4) + 20000, completion_tokens: 300,
      total_tokens: Math.round(chars / 4) + 20300, cost: (Math.round(chars / 4) + 20300) * 1e-6 } };
  };
  const { conv, step } = room(script, ['opus', 'sol']);
  await step({ kind: 'ask' });
  const r = E.estimate(conv, { kind: 'review' });
  check(r.usd > 2 * 20000 * 1e-6 && r.usd < 2 * 23000 * 1e-6, `estimate ${r.usd} ignores the search overhead`);
});

await test('A correction an earlier attempt showed arriving stays received after a retry fails (F3)', async () => {
  let n = 0;
  globalThis.fetch = async (url, opts) => {
    const body = JSON.parse(opts.body); n++;
    if (body.messages.at(-1).content === 'The total is 43.') {
      if (n === 3) return new Response('data: {"choices":[{"delta":{"content":"Starting"}}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"length"}]}\n\n', { status: 200 });
      return new Response('{"error":{"message":"busy"}}', { status: 503 });
    }
    return new Response(`data: {"choices":[{"delta":{"content":"${body.model} ok"}}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n`, { status: 200 });
  };
  const conv = E.newConversation({ question: 'Q', team: ['opus', 'sol'], date: 'd' });
  await E.runStep(conv, { kind: 'ask' }, { key: 'k' });
  const st = await E.runStep(conv, { kind: 'reply', seat: 'opus', parent: conv.steps[0].turns[0].id, text: 'The total is 43.' }, { key: 'k' });
  check(E.received(st), 'setup: a streamed start counts as received');
  await E.retryTurn(conv, 1, st.turns[0].id, { key: 'k' });           // the retry fails with no text
  check(!st.turns[0].ok && E.received(st), 'a failed retry erased the evidence the correction arrived');
  const back = H.sanitizeConversation(JSON.parse(JSON.stringify(conv)), E);
  check(E.received(back.steps[1]), 'the evidence did not survive reopening');
});

await test('Money running out is recognised from OpenRouter\'s stated reason, whatever the status', async () => {
  const meta = (http, detail, error) => ({ ok: false, http, error: error || (detail && detail.message) || `HTTP ${http}`, errorDetail: detail });
  const kind = m => (E.budgetProblem(m) || {}).kind || null;
  // The shapes in https://openrouter.ai/docs/api-reference/limits and /errors (read 2026-12-15).
  const keyLimit = { code: 403, message: 'Budget limit exceeded (key). $20.00 of $20.00 used; resets never.',
    metadata: { limit_source: 'openrouter_key_limit', scope: 'key_limit', limit_usd: 20, spend_usd: 20, resets_at: null } };
  check(kind(meta(403, keyLimit)) === 'key', 'key limit as 403');
  check(kind(meta(402, Object.assign({}, keyLimit, { code: 402 }))) === 'key', 'key limit as 402');
  const k = E.budgetProblem(meta(403, keyLimit));
  check(k.limit === 20 && k.spent === 20, 'the limit and spending were not read');
  check(kind(meta(402, { code: 402, message: 'Insufficient credits', metadata: { limit_source: 'openrouter_credits' } })) === 'credits', 'credits');
  // A bare 402 does not say whose money ran out: the account's or the key's.
  check(kind(meta(402, { code: 402, message: 'Your account or API key has insufficient credits.' })) === 'money', 'a bare 402');
  check(kind(meta(402, { code: 402, message: 'Budget limit exceeded (key). $20.00 of $20.00 used.' })) === 'key', 'a key limit without its reason');
  // A rate limit is not a budget; a stream's own error code counts even inside a 200.
  check(kind(meta(403, { code: 403, message: 'Rate limit exceeded' })) === null, 'a 403 rate limit');
  check(kind(meta(429, { code: 429, message: 'Token limit exceeded' })) === null, 'a token limit');
  check(kind(meta(200, { code: 402, message: 'Insufficient credits' })) === 'money', 'a 402 inside a stream');
  // Odd shapes from an imported file never throw.
  let threw = false;
  try { E.budgetProblem({ ok: false, http: 402, errorDetail: { message: { toString: null }, metadata: { limit_source: 7 } } }); } catch (_) { threw = true; }
  check(!threw, 'an object message threw');
  check(kind(meta(402, { code: 402, message: 'In-flight budget exhausted', metadata: { limit_source: 'openrouter_in_flight_budget' } })) === 'busy', 'in flight');
  check(kind(meta(403, { code: 403, message: 'Budget limit exceeded (workspace).', metadata: { limit_source: 'workspace_budget' } })) === 'budget', 'another budget');
  check(kind(meta(503, { code: 503, message: 'Provider overloaded' })) === null, 'an outage is not a money problem');
  check(kind(meta(401, { code: 401, message: 'No auth credentials found' })) === null, 'a bad key is not a money problem');
  check(E.budgetProblem({ ok: true, http: 402 }) === null && E.budgetProblem({ ok: false, aborted: true, http: 402 }) === null, 'answered or stopped turns');
  // The step reports the most pressing: no credit at all before one key's limit.
  const step = { turns: [{ ok: false, meta: meta(403, keyLimit) }, { ok: false, meta: meta(402, { code: 402, message: 'x', metadata: { limit_source: 'openrouter_credits' } }) }, { ok: true, meta: { ok: true } }] };
  check(E.stepBudgetProblem(step).kind === 'credits', 'the step did not report the most pressing problem');
});

await test('A 402 from the stub reaches the turn with OpenRouter\'s reason intact', async () => {
  globalThis.fetch = async () => new Response(JSON.stringify({ error: { code: 402, message: 'Insufficient credits', metadata: { limit_source: 'openrouter_credits' } } }), { status: 402 });
  const conv = E.newConversation({ question: 'Q', team: ['opus', 'sol'], date: 'd' });
  const st = await E.runStep(conv, { kind: 'ask' }, { key: 'k' });
  check(st.turns.every(t => !t.ok) && E.stepBudgetProblem(st).kind === 'credits', 'not recognised end to end');
});

await test('Claude writes the synthesis unless the user picks another seated model', async () => {
  check(E.synthesizerFor(['opus', 'sol', 'gemini'], null) === 'opus', 'Claude is not the default');
  check(E.synthesizerFor(['opus', 'sol'], 'sol') === 'sol', 'a pick was ignored');
  check(E.synthesizerFor(['sol', 'gemini'], null) === 'sol', 'without Claude, the first seat');
  check(E.synthesizerFor(['opus', 'gemini'], 'sol') === 'opus', 'an unseated pick was used');
  check(E.synthesizerFor(['gemini', 'opus', 'sol'], null) === 'opus', 'Claude not first: still Claude');
  check(E.synthByLine('opus') === 'Synthesized by Claude (Anthropic).' && !/deliberately/.test(E.synthByLine('sol')), 'byline');
});

await test('Revise asks each model for a new, complete answer, not a reply to the others', async () => {
  const { stub, conv, step } = room(defaultScript, ['opus', 'sol', 'gemini']);
  await step({ kind: 'ask' });
  let n = stub.calls.length;
  await step({ kind: 'revise' });                       // first sight of the others
  const first = stub.calls.slice(n).map(c => c.body.messages.at(-1).content);
  check(first.length === 3 && first.every(m => m.startsWith('Something you were not told') &&
    /not a reply to the others/.test(m) && /complete answer for the person who asked/.test(m) &&
    /without addressing them/.test(m) && /What changed:/.test(m)), 'first-sight revise does not ask for a rewrite');
  check(conv.steps[1].turns.every(t => t.frame.prompt === 'revise, first sight'), 'wrong wording on first sight');
  await step({ kind: 'room', text: 'And costs?' });
  n = stub.calls.length;
  await step({ kind: 'revise' });                       // has seen the room, something new to read
  const later = stub.calls.slice(n).map(c => c.body.messages.at(-1).content);
  check(later.every(m => m.startsWith('Here is what the others have said') && /not a reply to the others/.test(m)), 'later revise');
  for (const k of ['revise', 'revise, first sight', 'revise, nothing new']) {
    check(E.BUILTIN[k].endsWith(E.BUILTIN['revise, nothing new']), `${k} does not end with the rewrite instruction`);
  }
});

await test('A step sent with the earlier built-in Revise wording is not marked as edited', async () => {
  const old = 'Rewrite your answer to the original question in light of what the others said. Keep what ' +
    'held up, fix what did not, and say what you changed.';
  check(E.editedKeys({ sent: { 'revise, nothing new': old } }).length === 0, 'the old nothing-new wording is marked edited');
  check(E.editedKeys({ sent: { revise: 'Here is what the others have said since you last heard from them:\n\n{other answers}\n\n' + old } }).length === 0, 'the old revise wording is marked edited');
  check(E.editedKeys({ sent: { revise: E.BUILTIN.revise } }).length === 0, 'the new wording is marked edited');
  check(E.editedKeys({ sent: { revise: 'Mine. {other answers}' } }).join() === 'revise', 'an edit is not marked');
  check(E.editedKeys({ sent: { critique: old } }).join() === 'critique', 'a former Revise wording excuses another key');
});

await test('Revise tells a model with no earlier answer to skip the comparison (F3)', async () => {
  for (const k of ['revise', 'revise, first sight', 'revise, nothing new']) {
    check(/If you have not answered the question before, leave that paragraph out\./.test(E.BUILTIN[k]), `${k}: no way out for a model that never answered`);
    check(/previous answer to the question/.test(E.BUILTIN[k]) && !/your last answer/.test(E.BUILTIN[k]), `${k}: compares with the last turn, not the last answer`);
  }
});

await test('An edit that matches a retired built-in is still marked, and the record survives a reopen (F4)', async () => {
  const old = 'Rewrite your answer to the original question in light of what the others said. Keep what ' +
    'held up, fix what did not, and say what you changed.';
  const firstSight = 'Something you were not told: {who else was} asked that same question at the same moment, ' +
    'each of them alone and unaware of the rest — as were you. Here is what {it or each of them} ' +
    'said:\n\n{other answers}\n\n' + old;
  const { conv, step } = room(defaultScript, ['opus', 'sol']);
  await step({ kind: 'ask' });
  const st = await step({ kind: 'revise', instructions: { 'revise, first sight': firstSight } });
  check(st.sent['revise, first sight'] === firstSight, 'setup: the edit was not sent');
  check(E.editedKeys(st).join() === 'revise, first sight', `not marked: ${E.editedKeys(st)}`);
  check(E.editedKeys(conv.steps[0]).length === 0 && conv.steps[0].edited.length === 0, 'the Ask is marked');
  const back = H.sanitizeConversation(JSON.parse(JSON.stringify(conv)), E);
  check(back && E.editedKeys(back.steps[1]).join() === 'revise, first sight', 'the mark was lost on reopen');
  // A file cannot hide an edit by claiming none: wording that matches no built-in is marked anyway.
  const forged = JSON.parse(JSON.stringify(conv));
  forged.steps[1].sent['revise, first sight'] = 'Mine. {other answers}';
  forged.steps[1].edited = [];
  check(E.editedKeys(H.sanitizeConversation(forged, E).steps[1]).join() === 'revise, first sight', 'a file hid an edit');
});

await test('The pencil shows the wording a step would use now, and looking changes nothing', async () => {
  const { conv, step } = room(defaultScript, ['opus', 'sol']);
  await step({ kind: 'ask' });
  const before = JSON.stringify(conv);
  check(E.promptsFor(conv, { kind: 'revise' }).join() === 'revise, first sight', 'revise after ask');
  check(E.promptsFor(conv, { kind: 'review' }).join() === 'critique', 'review after ask');
  check(E.promptsFor(conv, { kind: 'synth', seat: 'opus' }).join() === 'synthesis', 'synth');
  check(JSON.stringify(conv) === before, 'looking changed the conversation');
  await step({ kind: 'review' });
  check(E.promptsFor(conv, { kind: 'revise' }).join() === 'revise', 'revise after review');
  await step({ kind: 'revise' });
  check(E.promptsFor(conv, { kind: 'revise' }).join() === 'revise', 'revise after revise: the others revised too');
  check(E.promptsFor(conv, { kind: 'review' }).join() === 'reconsider', 'review after review');
});

console.log(results.join('\n'));
console.log(failures ? `\n${failures} FAILED` : '\nAll release 4 engine tests passed.');
process.exit(failures ? 1 : 0);
