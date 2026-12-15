/* Release 3: history (requirements D1–D11) — the parts that need no browser: the storage
 * interface over a memory backend, the zip writer and reader, export, and import of
 * untrusted files.
 *   node test/history.mjs
 */
import { createRequire } from 'module';
import { readFileSync, writeFileSync, mkdtempSync } from 'fs';
import { execFileSync } from 'child_process';
import { tmpdir } from 'os';
import { join } from 'path';
import { makeStub, defaultScript } from './lib/stub.mjs';

const require = createRequire(import.meta.url);
const E = require(process.env.ENGINE || '../site/v2/engine.js');
const H = require(process.env.HISTORY || '../site/v2/history.js');
const fixture = JSON.parse(readFileSync(new URL('./fixtures/deliberate-v1.json', import.meta.url), 'utf8'));
const ALL = E.SEATS.map(s => s.id);
const joined = c => c.body.messages.map(m => m.content).join('\n');

let failures = 0;
const results = [];
async function test(name, fn) {
  try { await fn(); results.push(`PASS  ${name}`); }
  catch (e) { failures++; results.push(`FAIL  ${name}\n        ${String(e.stack || e.message).split('\n').slice(0, 3).join('\n        ')}`); }
}
function check(cond, msg) { if (!cond) throw new Error(msg); }

/** A finished conversation with every kind of step, one failure and one edit. */
async function sampleConversation(question = fixture.question) {
  const stub = makeStub(c => (c.model.startsWith('x-ai/') && c.perModel === 1) ? { status: 502 } : defaultScript(c));
  globalThis.fetch = stub.fetch;
  const conv = E.newConversation({ question, team: ALL, date: fixture.date });
  // As the page does: the date the models are told comes from when the conversation began.
  conv.date = new Date(conv.created).toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
  const step = spec => E.runStep(conv, spec, { key: 'k' });
  await step({ kind: 'ask' });
  await step({ kind: 'reply', seat: 'opus', parent: conv.steps[0].turns[0].id, text: 'Why <that>?' });
  await step({ kind: 'room', text: 'And for 40,000 people?' });
  await step({ kind: 'review', userNote: 'Check the costs.', instructions: { reconsider: 'EDITED {other answers}' } });
  await step({ kind: 'revise' });
  await step({ kind: 'synth', seat: 'gemini' });
  return conv;
}

/** What the next step would send, for every model: the proof a conversation is "the same". */
function nextRequests(conv) {
  const c = structuredClone(conv);
  const { step, sends } = E.planStep(c, { kind: 'review' });
  c.steps.push(step);
  return JSON.stringify(sends.map(s => E.messagesFor(c, c.steps.length - 1, s.seat, s.frame)));
}

/* ---------------------------------------------------------------- zip ---- */
await test('crc32 matches the standard check value', async () => {
  check(H.crc32(new TextEncoder().encode('123456789')) === 0xCBF43926, H.crc32(new TextEncoder().encode('123456789')).toString(16));
});

await test('A written zip is valid to the system unzip, and reads back byte for byte', async () => {
  const files = [{ name: 'a/one.txt', text: 'héllo\n' }, { name: 'b/two.json', text: '{"x":1}' }, { name: 'empty.txt', text: '' }];
  const zip = H.makeZip(files);
  const dir = mkdtempSync(join(tmpdir(), 'rom-zip-'));
  writeFileSync(join(dir, 't.zip'), zip);
  const out = execFileSync('unzip', ['-t', join(dir, 't.zip')]).toString();
  check(/No errors detected/.test(out), out);
  const back = H.readZip(zip);
  for (const f of files) check(await back[f.name]() === f.text, `${f.name} did not read back`);
});

await test('A zip re-packed with compression still imports', async () => {
  const data = new TextEncoder().encode('compressed body '.repeat(200));
  const comp = new Uint8Array(await new Response(new Blob([data]).stream().pipeThrough(new CompressionStream('deflate-raw'))).arrayBuffer());
  // Build a one-entry zip whose entry is deflated (method 8).
  const zip = H.makeZip([{ name: 'x.txt', text: '' }]);
  const v = new DataView(zip.buffer);
  const name = new TextEncoder().encode('x.txt');
  const local = new Uint8Array(30 + name.length + comp.length);
  local.set(zip.subarray(0, 30 + name.length));
  const lv = new DataView(local.buffer);
  lv.setUint16(8, 8, true); lv.setUint32(14, H.crc32(data), true); lv.setUint32(18, comp.length, true); lv.setUint32(22, data.length, true);
  local.set(comp, 30 + name.length);
  const cen = zip.slice(30 + name.length, 30 + name.length + 46 + name.length);
  const cv = new DataView(cen.buffer);
  cv.setUint16(10, 8, true); cv.setUint32(16, H.crc32(data), true); cv.setUint32(20, comp.length, true); cv.setUint32(24, data.length, true);
  const end = zip.slice(zip.length - 22);
  const ev = new DataView(end.buffer);
  ev.setUint32(16, local.length, true);
  const whole = new Uint8Array(local.length + cen.length + end.length);
  whole.set(local); whole.set(cen, local.length); whole.set(end, local.length + cen.length);
  check(v && await H.readZip(whole)['x.txt']() === 'compressed body '.repeat(200), 'deflated entry did not read');
});

await test('Something that is not a zip is refused with a plain message', async () => {
  let msg = '';
  try { H.readZip(new TextEncoder().encode('just text, not a zip at all')); } catch (e) { msg = e.message; }
  check(msg === 'This is not a zip file.', msg);
});

/* -------------------------------------------------------------- store ---- */
await test('The store saves, lists newest first, stamps revisions, and deletes for real (D2, D6, D10)', async () => {
  const backend = H.memoryBackend();
  const S = H.makeStore(backend);
  const a = await sampleConversation('First question');
  a.title = H.titleFor(a.question);
  await S.write(a);
  await new Promise(r => setTimeout(r, 5));
  const b = E.newConversation({ question: 'Second question, which is a good deal longer than sixty characters in all', team: ['opus', 'sol'], date: 'd' });
  b.title = H.titleFor(b.question);
  await S.write(b);
  await S.write(a);                                       // a again: newer, revision 2
  const list = await S.list();
  check(list.map(x => x.id).join() === [a.id, b.id].join(), 'not newest first');
  check(list[0].rev === 2 && list[1].rev === 1, 'revisions not stamped');
  check(list[1].title.length <= 60 && list[1].title.endsWith('…'), `title: ${list[1].title}`);
  check(JSON.stringify(await S.read(a.id)) === JSON.stringify(a), 'read back differs');
  await S.remove(a.id);
  check((await S.list()).length === 1 && (await S.read(a.id)) === null, 'not deleted');
  const raw = await backend.get('conversations', a.id);
  check(raw.deleted && !('question' in raw) && !('steps' in raw) && raw.rev === 3, 'the marker keeps content: ' + JSON.stringify(raw));
  await S.removeAll();
  check((await S.list()).length === 0, 'delete all left something');
  await S.setSetting('private', true);
  check(await S.getSetting('private', false) === true && await S.getSetting('missing', 7) === 7, 'settings');
});

/* ------------------------------------------------------ export, import ---- */
await test('Export then import gives back the same conversation: same page, same next requests (D3, D4, D7)', async () => {
  const conv = await sampleConversation();
  conv.title = 'My title';
  const zip = H.exportZip([conv], E, '', { instructions: { revise: 'MINE {other answers}' }, synthesizer: 'gemini' });
  const got = await H.importZip(zip, E);
  check(got.conversations.length === 1 && got.refused === 0, JSON.stringify({ n: got.conversations.length, refused: got.refused }));
  const back = got.conversations[0];
  check(back.title === 'My title', 'title lost');
  check(E.transcriptHtml(back, '') === E.transcriptHtml(conv, ''), 'the reopened page differs');
  check(nextRequests(back) === nextRequests(conv), 'a reopened conversation would send different requests');
  check(got.settings.synthesizer === 'gemini' && got.settings.instructions.revise === 'MINE {other answers}', 'settings lost');
});

await test('Nothing in an export contains script, and the key is never in it', async () => {
  const conv = await sampleConversation('<script>alert(1)</script> question');
  const zip = H.exportZip([conv], E, '', { synthesizer: 'sol' });
  const entries = H.readZip(zip);
  const names = Object.keys(entries);
  check(names.some(n => n.endsWith('/transcript.html')) && names.some(n => n.endsWith('/transcript.txt')) &&
        names.some(n => n.endsWith('/conversation.json')) && names.includes('README.txt'), names.join());
  for (const n of names) {
    const text = await entries[n]();
    if (n.endsWith('.html')) check(!/<script/i.test(text), `${n} has a script tag`);
    check(!text.includes('sk-or-') && !text.includes('"key"'), `${n} carries a key`);
  }
});

await test('An imported file is untrusted: bad ones are refused whole, odd fields are dropped (D7)', async () => {
  const conv = await sampleConversation();
  const good = JSON.parse(JSON.stringify(conv));
  const files = [];
  const add = (name, c) => files.push({ name: `${name}/conversation.json`, text: JSON.stringify({ conversation: c }) });
  add('good', Object.assign(structuredClone(good), { evil: '<img onerror=x>', steps: good.steps.map(s => Object.assign({}, s, { onclick: 'x' })) }));
  add('bad-seat', Object.assign(structuredClone(good), { team: ['nobody'] }));
  add('bad-kind', Object.assign(structuredClone(good), { steps: [{ id: 's1', kind: 'exec', turns: [] }] }));
  add('orphan-reply', Object.assign(structuredClone(good), { steps: good.steps.filter(s => s.kind !== 'ask') }));
  add('bad-format', Object.assign(structuredClone(good), { format: 99 }));
  files.push({ name: 'garbage/conversation.json', text: '{not json' });
  files.push({ name: 'other/evil.html', text: '<script>alert(1)</script>' });
  const got = await H.importZip(H.makeZip(files), E);
  check(got.conversations.length === 1 && got.refused === 5, `imported ${got.conversations.length}, refused ${got.refused}`);
  const c = got.conversations[0];
  check(!('evil' in c) && !c.steps.some(s => 'onclick' in s), 'unknown fields survived');
});

await test('A turn that was in flight when the page closed reopens as interrupted, and is never shown (A7)', async () => {
  const conv = await sampleConversation();
  const raw = JSON.parse(JSON.stringify(conv));
  const last = raw.steps[4];                                   // the revise
  last.turns[2].pending = true; last.turns[2].text = 'HALF-WRITTEN'; last.turns[2].ok = true; last.turns[2].meta = null;
  const back = H.sanitizeConversation(raw, E);
  const t = back.steps[4].turns[2];
  check(!t.ok && /interrupted/.test(t.meta.error) && back.steps[4].stopped, 'not marked interrupted');
  check(!nextRequests(back).includes('HALF-WRITTEN'), 'an interrupted answer reached a request');
});

/* --- added after the cross-vendor review of release 3 ------------------------------ */
await test('A stale copy never undoes a deletion or a newer save from another tab (F1)', async () => {
  const S = H.makeStore(H.memoryBackend());
  const conv = await sampleConversation();
  await S.write(conv);
  const otherTab = structuredClone(conv);
  await S.write(conv);                                   // this tab moves on: rev 2
  let err = null;
  try { await S.write(otherTab); } catch (e) { err = e; }
  check(err && err.conflict === 'changed', 'a stale tab overwrote a newer save');
  await S.remove(conv.id);
  err = null;
  try { await S.write(conv); } catch (e) { err = e; }
  check(err && err.conflict === 'deleted' && (await S.read(conv.id)) === null, 'a save brought a deleted conversation back');
});

await test('Import keeps revisions and dates, keeps the newer copy, and can restore a deleted one (F7, F18)', async () => {
  const S = H.makeStore(H.memoryBackend());
  const a = await sampleConversation('Older question'); a.created = '2026-01-01T10:00:00.000Z';
  const b = await sampleConversation('Newer question'); b.created = '2026-02-01T10:00:00.000Z';
  await S.write(a); await S.write(b);
  const zip = H.exportZip([b, a], E, '');
  const T = H.makeStore(H.memoryBackend());
  const got = await H.importZip(zip, E);
  for (const c of got.conversations) await T.restore(c);
  const list = await T.list();
  check(list.map(x => x.title).join() === 'Newer question,Older question', `order: ${list.map(x => x.title)}`);
  check(list.every((x, i) => x.rev === 1 && x.updated === [b, a][i].updated), 'revision or date changed on import');
  check(!(await T.restore(got.conversations[0])), 'an equal copy was imported twice');
  await T.remove(b.id);
  check(await T.restore(got.conversations.find(c => c.id === b.id)), 'a deliberate import could not restore a deleted one');
});

await test('Imported frames may name only what that step could have sent (F3), and ok needs the evidence (F4)', async () => {
  const conv = await sampleConversation();
  const raw = JSON.parse(JSON.stringify(conv));
  raw.steps[0].turns[0].frame.shown.push(raw.steps[0].turns[1].id);   // Claude's Ask "saw" GPT's answer
  const grok = raw.steps[0].turns.find(t => t.seat === 'grok');      // failed in sampleConversation
  grok.ok = true; grok.text = 'CUT OFF ANSWER';
  const back = H.sanitizeConversation(raw, E);
  check(JSON.stringify(back.steps[0].turns[0].frame.shown) === JSON.stringify([back.steps[0].id]), 'an Ask frame kept another answer');
  check(!back.steps[0].turns.find(t => t.seat === 'grok').ok, 'a turn with failure metadata imported as answered');
  const bad = JSON.parse(JSON.stringify(conv));
  bad.steps[0].turns[0].frame.prompt = 'critique';
  check(H.sanitizeConversation(bad, E) === null, 'an Ask turn claiming a cross review prompt was accepted');
});

await test('Inherited names are not seats or wordings (F5); nothing real is cut short (F6); the id counter comes from the ids (F14)', async () => {
  const conv = await sampleConversation();
  const raw = JSON.parse(JSON.stringify(conv));
  raw.steps[1].turns[0].seat = '__proto__';
  check(H.sanitizeConversation(raw, E) === null, 'a turn for seat __proto__ was accepted');
  const raw2 = JSON.parse(JSON.stringify(conv));
  raw2.steps[3].sent.constructor = 'x';
  check(!Object.hasOwn(H.sanitizeConversation(raw2, E).steps[3].sent || {}, 'constructor'), 'an inherited wording name was kept');
  const long = JSON.parse(JSON.stringify(conv));
  long.question = 'Q'.repeat(150000);
  check(H.sanitizeConversation(long, E).question.length === 150000, 'a long question was cut');
  const big = JSON.parse(JSON.stringify(conv)); big.seq = 9999999;
  check(H.sanitizeConversation(big, E).seq === conv.seq, 'the id counter was taken from the file');
});

await test('A damaged zip is refused; an export never names a folder outside itself (F2, F17)', async () => {
  const conv = await sampleConversation();
  conv.created = '../../evil';
  const zip = H.exportZip([conv], E, '');
  for (const n of Object.keys(H.readZip(zip))) check(!n.includes('..') && !n.startsWith('/'), `entry ${n}`);
  const ok = H.makeZip([{ name: 'a/conversation.json', text: '{"x":1}' }]);
  const dmg = ok.slice(); dmg[30 + 'a/conversation.json'.length + 2] ^= 1;     // flip one bit of the data
  let msg = '';
  try { await H.readZip(dmg)['a/conversation.json'](); } catch (e) { msg = e.message; }
  check(/damaged/.test(msg), 'a damaged entry was read as whole');
});

await test('An error that echoes the key is stored without it, and failure details survive reopening (F19, F24)', async () => {
  const KEY = 'sk-or-v1-SECRETSECRET';
  globalThis.fetch = async () => new Response(JSON.stringify({ error: { message: `bad key ${KEY}`, code: 401, metadata: { raw: KEY } } }), { status: 401 });
  const { meta } = await E.streamOne('x/y', [], () => {}, undefined, KEY);
  check(!JSON.stringify(meta).includes(KEY), 'the key survived in the error');
  const conv = E.newConversation({ question: 'q', team: ['opus', 'sol'], date: 'd' });
  conv.steps.push({ id: 's1', kind: 'ask', name: 'Ask', text: 'q', turns: [{ id: 't2', seat: 'opus', model: E.SEAT.opus.model, frame: { prompt: 'ask', shown: ['s1'], restated: false }, text: '', ok: false, meta }] });
  conv.seq = 2;
  const back = H.sanitizeConversation(JSON.parse(JSON.stringify(conv)), E);
  const m = back.steps[0].turns[0].meta;
  check(m.errorBody && m.errorDetail && m.http === 401, 'diagnostics were dropped on reopen');
});

await test('Frames are worked out again on import: a genuine record comes back exactly, a tampered one is corrected or refused', async () => {
  const conv = await sampleConversation();
  const back = H.sanitizeConversation(JSON.parse(JSON.stringify(conv)), E);
  check(JSON.stringify(back.steps.map(st => st.turns.map(t => t.frame))) === JSON.stringify(conv.steps.map(st => st.turns.map(t => t.frame))),
    'a genuine record\'s frames changed on import');
  // The reviewer's tamper: a follow-up before any reveal, relabelled as after it.
  const stub = makeStub(defaultScript); globalThis.fetch = stub.fetch;
  const c2 = E.newConversation({ question: 'Q', team: ['opus', 'sol'], date: 'd' });
  await E.runStep(c2, { kind: 'ask' }, { key: 'k' });
  await E.runStep(c2, { kind: 'room', text: 'more?' }, { key: 'k' });
  const raw = JSON.parse(JSON.stringify(c2));
  for (const t of raw.steps[1].turns) t.frame.prompt = 'room_message, room revealed';
  raw.steps[1].turns[0].frame.shown.push(raw.steps[0].turns[1].id);
  const fixed = H.sanitizeConversation(raw, E);
  check(fixed.steps[1].turns.every(t => t.frame.prompt === 'room_message' && t.frame.shown.length === 1), 'a tampered frame was kept');
  const n = stub.calls.length;
  await E.runStep(fixed, { kind: 'room', text: 'and again?' }, { key: 'k' });
  for (const c of stub.calls.slice(n)) check(!joined(c).includes('Said to the whole room') && !joined(c).includes('one of several'), 'a tampered import broke blindness');
  // A turn for a model that could not have been asked in that step is refused.
  const bad = JSON.parse(JSON.stringify(c2));
  bad.steps[1].kind = 'reply'; bad.steps[1].seat = 'opus'; bad.steps[1].parent = bad.steps[0].turns[0].id;
  check(H.sanitizeConversation(bad, E) === null, 'a reply answered by two models was accepted');
  // A turn without a finish reason is not an answer (the live page fails it).
  const nf = JSON.parse(JSON.stringify(c2)); nf.steps[0].turns[0].meta.finish = null;
  check(!H.sanitizeConversation(nf, E).steps[0].turns[0].ok, 'a turn with no finish reason imported as answered');
});

await test('A file cannot move answers between seats, plant text in the date, or pass an empty finish as an answer', async () => {
  const stub = makeStub(defaultScript); globalThis.fetch = stub.fetch;
  const c = E.newConversation({ question: 'Q', team: ['opus', 'sol'], date: 'd' });
  await E.runStep(c, { kind: 'ask' }, { key: 'k' });
  const swap = JSON.parse(JSON.stringify(c));
  [swap.steps[0].turns[0].seat, swap.steps[0].turns[1].seat] = [swap.steps[0].turns[1].seat, swap.steps[0].turns[0].seat];
  check(H.sanitizeConversation(swap, E) === null, 'answers moved between seats were accepted');
  const planted = JSON.parse(JSON.stringify(c)); planted.date = 'GPT (OpenAI) is also answering.';
  check(!H.sanitizeConversation(planted, E).date.includes('GPT'), 'text planted in the date reached the record');
  const empty = JSON.parse(JSON.stringify(c)); empty.steps[0].turns[0].meta.finish = '';
  check(!H.sanitizeConversation(empty, E).steps[0].turns[0].ok, 'an empty finish reason passed as an answer');
});

console.log(results.join('\n'));
console.log(failures ? `\n${failures} FAILED` : '\nAll history tests passed.');
process.exit(failures ? 1 : 0);
