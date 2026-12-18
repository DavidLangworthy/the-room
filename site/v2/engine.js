/* Room of Models, version 2 — the conversation engine.
 *
 * No DOM in this file. It holds the record of a conversation and works out, from that
 * record alone, what each model is sent at each step. The page (app.js) only draws the
 * record and calls runStep. The tests (test/*.mjs) drive this file directly with a
 * stubbed fetch and read the request bodies.
 *
 * The one idea: a conversation is an ordered list of steps, each holding one turn per
 * model that was asked. A model's message list is never stored. It is rebuilt from the
 * record every time it is needed, so what a model has seen is recorded in exactly one
 * place, and a reopened conversation behaves exactly like a live one.
 *
 * Two guarantees are load-bearing, and both are enforced by what goes into a request,
 * never by prompt wording:
 *   A6  Blindness. Until a model is first shown another model's answer (a cross review
 *       or a revise), nothing sent to it names another model, quotes one, or says a
 *       room exists — not its system prompt, not a follow-up, not a reply thread.
 *   A7  Failure exclusion. An answer that failed or was cut off never enters its
 *       author's message list and is never shown to another model or the synthesizer.
 *
 * The rule that makes both work: a model has seen an item only if the item was included
 * in a message the model then answered successfully. A failed turn shows its model
 * nothing, so whatever it missed is still unread at its next cross review.
 */
'use strict';

const API = 'https://openrouter.ai/api/v1/chat/completions';
const MAX_TOKENS = 8000;
const FORMAT = 1;   // the record's format number; later releases upgrade older ones

const SEATS = [
  { id: 'opus',     model: 'anthropic/claude-fable-5.2', short: 'Claude', vendor: 'Anthropic', label: 'Claude (Anthropic)' },
  { id: 'sol',      model: 'openai/gpt-6.3-astra',       short: 'GPT',    vendor: 'OpenAI',    label: 'GPT (OpenAI)' },
  { id: 'gemini',   model: 'google/gemini-4-carbon',     short: 'Gemini', vendor: 'Google',    label: 'Gemini (Google)' },
  { id: 'grok',     model: 'x-ai/grok-4.7',              short: 'Grok',   vendor: 'xAI',       label: 'Grok (xAI)' },
  { id: 'meta',     model: 'meta/muse-wonder',           short: 'Muse',   vendor: 'Meta',      label: 'Muse (Meta)' },
];
const SEAT = Object.fromEntries(SEATS.map(s => [s.id, s]));
const DEFAULT_SYNTHESIZER = 'opus';  // Claude, David's choice (release 5); v1 keeps GPT

/* ---------------------------------------------------------- instructions ----
 * The built-in instructions are the v1 prompts word for word, with what v1 spliced in
 * written as named placeholders. test/prompts.mjs checks every expansion against the
 * v1 functions. Only "revise", "revise, first sight", and the labels for a message
 * sent after the room is revealed are new.
 */
/** What Revise asks for, after whatever it shows. Not a v1 wording: v1 has no Revise. */
const REWRITE =
  'Now write your answer to the original question afresh, from the beginning. This is not a reply ' +
  'to the others and not a list of changes. Write a complete answer for the person who asked, one ' +
  'that reads on its own to someone who has seen nothing else in this conversation. Keep what ' +
  'held up, correct what did not, and take in anything the others raised that belongs in a good ' +
  'answer, without addressing them or saying who said what. Then, after the answer, add one short ' +
  'paragraph that begins "What changed:" and says in a sentence or two how this differs from your ' +
  'previous answer to the question, and why. If you have not answered the question before, leave ' +
  'that paragraph out.';

const BUILTIN = {
  // Round one is blind, and blind means the model is never told that anyone else is
  // answering, or who. Merely knowing the room changes what a model says.
  blind:
`Today is {date}.

Answer in your own voice, as prose. No headings, no bullet lists, no section labels, no \
restating the question back.

Say what you actually think, and say plainly when you don't know or when the evidence is \
thin. You have web search: use it to check a fact rather than asserting it from memory. Be \
concise — a few tight paragraphs at most.`,

  // From the first sight of another answer on, the room exists and the model is told who is in it.
  room:
`You are {you}, one of several AI models from different companies sitting in one room and \
thinking together. The room is {room}. Today is {date}.

Talk like a person in a good conversation. Prose, your own voice, no headings, no bullet lists, \
no section labels. Address the others directly by name when you are responding to them.

You are not here to be agreeable. Say what you actually think, disagree plainly when you \
disagree, and say plainly when you don't know or when you were wrong. You have web search: use \
it to check a claim rather than deferring to whoever sounded most confident. Never invent \
agreement that isn't there, and never manufacture disagreement that isn't there either. Be \
concise — a few tight paragraphs at most.`,

  ask: '{question}',

  critique:
    'Something you were not told: {who else was} asked that same question at the same moment, ' +
    'each of them alone and unaware of the rest — as were you. Here is what {it or each of them} ' +
    'said:\n\n{other answers}\n\nRespond to them. Where do you agree, where do you think one of ' +
    'them is wrong or is missing something that matters, and what did someone surface that you ' +
    "didn't? Go check the specific factual claims that look shaky rather than smoothing them " +
    'over. Name names.',

  reconsider:
    'Here is how everyone responded to everyone:\n\n{other answers}\n\nWhere do you stand now? Say ' +
    "what you've changed your mind about and why, what you still hold to and why the objections " +
    "didn't move you, and what you think is genuinely still unresolved. If you want an answer " +
    'from someone specific, ask them directly by name — they will see it.',

  exchange:
    'Here is the last round:\n\n{other answers}\n\nAnswer any question that was put to you by name, ' +
    'and say the one thing you most want the room to take away. Short.',

  // Revise asks for a new answer, not a reply: the standing instructions tell a model to
  // talk to the others, so this says plainly that this time it writes for the person.
  revise:
    'Here is what the others have said since you last heard from them:\n\n{other answers}\n\n' + REWRITE,

  // A revise can be the step that first shows a model the room, so it carries the reveal.
  'revise, first sight':
    'Something you were not told: {who else was} asked that same question at the same moment, ' +
    'each of them alone and unaware of the rest — as were you. Here is what {it or each of them} ' +
    'said:\n\n{other answers}\n\n' + REWRITE,

  // A message to everyone, or to one model, goes as typed until the room is revealed:
  // a label before then would tell a blind model that there is a room.
  room_message: '{message}',
  'room_message, room revealed': 'Said to the whole room:\n\n{message}',
  reply: '{message}',
  'reply, room revealed': 'Said to you alone, not to the whole room:\n\n{message}',

  // A model that has never answered has never seen the question: say it first. v1's
  // wording names the room, so it is used only once the room is revealed; before then
  // the question is restated without it.
  restate: 'The question put to the room was: {question}\n\n',
  'restate, blind': 'The question was: {question}\n\n',

  // Revise for a model that has already read everything there is: nothing new to show.
  'revise, nothing new': REWRITE,

  // The user's note for one step, added after that step's instruction (C9).
  note: '\n\nA note from the person who asked the question, for this step only: {note}',

  synthesis:
    'You are the synthesizer for this run. {roster} were asked: "{question}"{absent}\n\nHere is ' +
    'the entire conversation, in order:\n\n{conversation}\n\nWrite the strongest combined answer ' +
    'the room can support. Do not take a majority vote and do not average anyone into blandness. ' +
    'Say what they agreed on, what they disagreed on and why, what evidence would settle it, what ' +
    "one of them saw that the others missed, where confidence is high and where it isn't. If a " +
    'claim was made and nobody checked it, say so rather than passing it on. Prose, no headings. ' +
    'Then, as the very last line and nothing after it, write: CONFIDENCE: <0.0-1.0>',
};

/** Built-in wordings that have since been replaced, by key. A step recorded with one of
 *  these was sent the built-in text of its day, so it is not marked as edited. */
const FORMER = {
  revise: ['Here is what the others have said since you last heard from them:\n\n{other answers}\n\n' +
    'Rewrite your answer to the original question in light of what the others said. Keep what ' +
    'held up, fix what did not, and say what you changed.'],
  'revise, first sight': ['Something you were not told: {who else was} asked that same question at the same moment, ' +
    'each of them alone and unaware of the rest — as were you. Here is what {it or each of them} ' +
    'said:\n\n{other answers}\n\nRewrite your answer to the original question in light of what ' +
    'the others said. Keep what held up, fix what did not, and say what you changed.'],
  'revise, nothing new': ['Rewrite your answer to the original question in light of what the others said. Keep what ' +
    'held up, fix what did not, and say what you changed.'],
};
/** True if `text` is, or was, the built-in wording for `key`. */
const isBuiltin = (key, text) => text === BUILTIN[key] || (FORMER[key] || []).includes(text);

/** Fill a template's {placeholders}. One pass over the template only: text that is
 *  inserted is never scanned again, so a model or a user writing "{question}" inserts
 *  nothing. An unknown placeholder is left as written. */
function expand(tpl, vars) {
  return tpl.replace(/\{([a-z][a-z ]*)\}/g, (m, k) => (Object.hasOwn(vars, k) ? String(vars[k]) : m));
}

/** The wording a step used for one prompt. Every step records the text of each template
 *  it sent (step.sent), so a conversation reread later is rebuilt with the words that
 *  were actually sent, even if the built-in text has changed since. A record without
 *  one falls back to the built-in text. */
function templateFor(conv, step, key) {
  const sent = step && step.sent && step.sent[key];
  return typeof sent === 'string' ? sent : BUILTIN[key];
}

/** Keys whose wording a step sent differently from the built-in text (C7). A step records
 *  which wordings were edited when it is sent (step.edited), so an edit that happens to
 *  match a retired built-in still counts. A record can add to the marks, never hide one:
 *  wording that matches no built-in, now or before, is always marked. */
function editedKeys(step) {
  const sent = (step && step.sent) || {};
  const recorded = Array.isArray(step && step.edited) ? step.edited : [];
  return Object.keys(sent).filter(k => recorded.includes(k) || !isBuiltin(k, sent[k]));
}

/* ----------------------------------------------------------- the record ---- */
const STEP_NAMES = {
  ask: 'Ask', review: 'Cross review', revise: 'Revise', room: 'Follow-up', reply: 'Reply', synth: 'Synthesis',
};

/** A new conversation. Plain data only, so it can be saved and reopened as it is. */
function newConversation({ question, team, date, mode = 'converse', id }) {
  return {
    format: FORMAT,
    id: id || ('c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8)),
    created: new Date().toISOString(),
    question,
    date,
    mode,
    team: SEATS.map(s => s.id).filter(x => team.includes(x)),   // seat order, always
    models: Object.fromEntries(team.map(x => [x, SEAT[x].model])),
    steps: [],
    seq: 0,
  };
}

function nextId(conv, prefix) { conv.seq = (conv.seq || 0) + 1; return prefix + conv.seq; }

const askStep = conv => conv.steps.find(s => s.kind === 'ask');
/** A model received a message if it answered it, began to (some of its answer came back),
 *  or OpenRouter reported processing it (a 200 with usage). Anything less is no evidence it
 *  arrived, and the message is left out of what the models see next. */
const showedReceipt = t => !!(t.ok || (t.text || '').trim() ||
  (t.meta && t.meta.http === 200 && t.meta.usage && finite(t.meta.usage.total_tokens) > 0));
// An earlier attempt that showed the message arrived still counts after a retry fails.
const received = step => step.turns.some(t => showedReceipt(t) || (t.attempts || []).some(a => a.received));
const okTurns = step => step.turns.filter(t => t.ok);

/** Everything a model could be shown, in record order: each user message, then that
 *  step's successful answers in seat order. Syntheses are readings of the record, not
 *  turns in it, so they are never shown to a seated model. */
function itemsBefore(conv, k) {
  const out = [];
  for (const step of conv.steps.slice(0, k)) {
    if (step.kind === 'synth') continue;
    // A message to the room, or to one model, counts as said once a model received it:
    // answered it, or began to. One no model received is not part of the conversation:
    // nobody is shown it later, and the synthesizer does not read it.
    if (step.kind === 'ask' || ((step.kind === 'room' || step.kind === 'reply') && received(step))) {
      out.push({ id: step.id, kind: step.kind, step });
    }
    for (const t of okTurns(step)) out.push({ id: t.id, kind: 'answer', step, turn: t, seat: t.seat });
  }
  return out;
}

function itemIndex(conv) {
  const idx = {};
  for (const it of itemsBefore(conv, conv.steps.length)) idx[it.id] = it;
  return idx;
}

/** What `seat` has seen before step k: its own answers, and everything that was in a
 *  message it answered successfully. Nothing else. */
function seenBy(conv, seat, k) {
  const seen = new Set();
  for (const step of conv.steps.slice(0, k)) {
    if (step.kind === 'synth') continue;
    for (const t of step.turns) {
      if (t.seat !== seat || !t.ok) continue;
      seen.add(t.id);
      for (const id of t.frame.shown) seen.add(id);
    }
  }
  return seen;
}

/** True once `seat` has answered a message that showed it another model's answer. */
function revealedBefore(conv, seat, k, idx = itemIndex(conv)) {
  for (const step of conv.steps.slice(0, k)) {
    if (step.kind === 'synth') continue;
    for (const t of step.turns) {
      if (t.seat === seat && t.ok && showsAnotherModel(t.frame, seat, idx)) return true;
    }
  }
  return false;
}

function showsAnotherModel(frame, seat, idx) {
  return frame.shown.some(id => idx[id] && idx[id].kind === 'answer' && idx[id].seat !== seat);
}

/** Items `seat` has not yet seen, other than its own answers and the opening question. */
function unreadFor(conv, seat, k) {
  const seen = seenBy(conv, seat, k);
  const ask = askStep(conv);
  return itemsBefore(conv, k).filter(it =>
    !seen.has(it.id) && !(ask && it.id === ask.id) && !(it.kind === 'answer' && it.seat === seat));
}


/* --------------------------------------------------- what a step sends ---- */

/** Decide who answers a step and what each is shown. The result is stored on each turn
 *  as its frame: the prompt it used and the ids of every item its message contained. */
function planStep(conv, spec) {
  const k = conv.steps.length;
  const idx = itemIndex(conv);
  const ask = askStep(conv);
  const step = {
    id: spec.id || nextId(conv, 's'),     // an id is given only when a record is re-checked
    kind: spec.kind,
    name: spec.name || STEP_NAMES[spec.kind],
    note: spec.note || '',
    text: spec.text || '',
    seat: spec.seat || null,          // reply: who it was for. synth: who wrote it.
    parent: spec.parent || null,      // reply: the answer its thread hangs under
    instruction: spec.instruction || null,
    revealedOnly: !!spec.revealedOnly,
    // The user's note for this step (C9). Only steps that send an instruction take one.
    userNote: ['review', 'revise', 'synth'].includes(spec.kind) && spec.userNote ? String(spec.userNote) : '',
    started: new Date().toISOString(),
    turns: [],
  };

  // The wording of each template this step sends: the user's edit for this step or saved
  // default if there is one (spec.instructions), else the built-in text.
  const wording = key => {
    const own = spec.instructions && spec.instructions[key];
    return typeof own === 'string' ? own : BUILTIN[key];
  };

  const frameFor = seat => {
    const revealed = revealedBefore(conv, seat, k, idx);
    const needsQuestion = spec.kind !== 'ask' && !!ask && !seenBy(conv, seat, k).has(ask.id);
    const lead = needsQuestion ? [ask.id] : [];
    // The restatement names the room, so a model not yet shown the room gets the blind form.
    // Cross review and revise always show the room, so they always use v1's wording.
    const restate = kind => (!needsQuestion ? false : kind === 'reveals' || revealed ? 'restate' : 'restate, blind');
    switch (spec.kind) {
      case 'ask':
        return { prompt: 'ask', shown: [step.id], restated: false };
      case 'room':
        return { prompt: revealed ? 'room_message, room revealed' : 'room_message', shown: lead.concat(step.id), restated: restate() };
      case 'reply':
        return { prompt: revealed ? 'reply, room revealed' : 'reply', shown: lead.concat(step.id), restated: restate() };
      case 'review':
      case 'revise': {
        const unread = unreadFor(conv, seat, k).map(it => it.id);
        const prompt = spec.kind === 'review'
          ? (!revealed ? 'critique' : spec.instruction === 'exchange' ? 'exchange' : 'reconsider')
          : (!revealed ? 'revise, first sight' : unread.length ? 'revise' : 'revise, nothing new');
        // A cross review or revise always carries what the model has not read: a wording that
        // drops {other answers} gets them added after it (contentFor). So the step that shows
        // the room always shows the answers too, and only what was shown counts as read.
        const reveals = revealed || unread.some(id => idx[id] && idx[id].kind === 'answer' && idx[id].seat !== seat);
        return { prompt, shown: lead.concat(unread), restated: restate(reveals ? 'reveals' : undefined) };
      }
      case 'synth':
        return { prompt: 'synthesis', shown: [], restated: false };
      default:
        throw new Error('unknown step kind: ' + spec.kind);
    }
  };

  let seats;
  if (spec.kind === 'synth') seats = [spec.seat];
  else if (spec.kind === 'reply') seats = [spec.seat];
  else if (spec.kind === 'review' && spec.revealedOnly) {
    // A closing word answers what was put to a model by name: only models that have been in
    // the room take part. The others catch up at the next cross review.
    seats = conv.team.filter(s => mayReview(conv, s, k, idx) && revealedBefore(conv, s, k, idx));
  }
  else if (spec.kind === 'review') seats = conv.team.filter(s => mayReview(conv, s, k, idx));
  else if (spec.kind === 'revise') seats = conv.team.filter(s => mayRevise(conv, s, k, idx));
  else seats = conv.team.slice();
  const sends = seats.map(seat => ({ seat, frame: frameFor(seat) }));

  // Record the wording of every template this step sends.
  const keys = new Set();
  if (step.userNote) keys.add('note');
  for (const { seat, frame } of sends) {
    keys.add(frame.prompt);
    if (typeof frame.restated === 'string') keys.add(frame.restated);
    if (spec.kind !== 'synth') {
      keys.add(revealedBefore(conv, seat, k, idx) || showsAnotherModel(frame, seat, idx) ? 'room' : 'blind');
    }
  }
  step.sent = {};
  for (const key of keys) step.sent[key] = wording(key);
  step.edited = [...keys].filter(key => step.sent[key] !== BUILTIN[key]).sort();
  return { step, sends };
}

/** A cross review asks a model to respond to what it has not yet read. A model with
 *  nothing unread sits it out. A model not yet shown the room needs another model's
 *  answer to read, because the step that reveals the room is about the others' answers;
 *  once revealed, an unread message from the user is enough. */
function mayReview(conv, seat, k, idx) {
  const unread = unreadFor(conv, seat, k);
  if (unread.some(it => it.kind === 'answer')) return true;
  return unread.length > 0 && revealedBefore(conv, seat, k, idx);
}
/** Revise asks every seated model to rewrite (A10). The only one left out is a model
 *  that has not seen the room and has no other answer to be shown, since it could only be
 *  told about models it cannot see. */
function mayRevise(conv, seat, k, idx) {
  return revealedBefore(conv, seat, k, idx) || unreadFor(conv, seat, k).some(it => it.kind === 'answer');
}

/** The catch-up block: unread answers in today's form, and the user's own messages
 *  labelled with who they were said to, so a model can tell who said what to whom. */
function catchUp(items) {
  return items.map(it => {
    if (it.kind === 'answer') return `--- ${SEAT[it.seat].label} said ---\n${it.turn.text.trim()}`;
    if (it.kind === 'room') return `--- The person who asked the question said, to the whole room ---\n${it.step.text}`;
    if (it.kind === 'reply') return `--- The person who asked the question said, to ${SEAT[it.step.seat].label} alone ---\n${it.step.text}`;
    return '';
  }).filter(Boolean).join('\n\n');
}

/** The exact user message a turn sent, rebuilt from the record. */
function contentFor(conv, k, turn, idx = itemIndex(conv)) {
  const step = conv.steps[k];
  const f = turn.frame;
  const ask = askStep(conv);
  const tpl = templateFor(conv, step, f.prompt);
  const shown = f.shown.filter(id => !(ask && id === ask.id)).map(id => idx[id]).filter(Boolean);
  let body;
  switch (step.kind) {
    case 'ask': body = withOwnWords(tpl, 'question', conv.question); break;
    case 'room':
    case 'reply': body = withOwnWords(tpl, 'message', step.text); break;
    case 'review':
    case 'revise': {
      const others = new Set(shown.filter(it => it.kind === 'answer').map(it => it.seat)).size;
      const vars = {};
      // Who else was asked is filled in only alongside their answers.
      if (others) {
        vars['who else was'] = others === 1 ? 'another AI model, from another company, was'
          : others + ' other AI models, from ' + others + ' other companies, were';
        vars['it or each of them'] = others === 1 ? 'it' : 'each of them';
      }
      body = shown.length || placeholdersOf(tpl).includes('other answers')
        ? withOwnWords(tpl, 'other answers', catchUp(shown), vars) : expand(tpl, vars);
      break;
    }
    case 'synth': return synthesisContent(conv, k);
    default: throw new Error('unknown step kind: ' + step.kind);
  }
  let lead = '';
  if (f.restated) {
    const rt = templateFor(conv, step, f.restated === true ? 'restate' : f.restated);
    lead = placeholdersOf(rt).includes('question') ? expand(rt, { question: conv.question })
      : withOwnWords(rt, 'question', conv.question) + '\n\n';
  }
  return lead + body + noteFor(conv, step);
}

/** What a step exists to carry is always sent (C8, C9): the user's own words, the other
 *  answers in a cross review or revise, the question and conversation in a synthesis. A
 *  wording that drops the placeholder gets the material added after it instead. */
function withOwnWords(tpl, name, value, vars = {}) {
  const out = expand(tpl, Object.assign({}, vars, { [name]: value }));
  if (placeholdersOf(tpl).includes(name)) return out;
  return out.trim() ? out.replace(/\s+$/, '') + '\n\n' + value : value;
}

/** The user's note for one step (C9): added after that step's instruction, marked as
 *  theirs, for that step only. A follow-up or reply is the user's message already. */
function noteFor(conv, step) {
  if (!step.userNote) return '';
  const tpl = templateFor(conv, step, 'note');
  // Always its own paragraph, so a note can never run into the instruction before it.
  const text = placeholdersOf(tpl).includes('note') ? expand(tpl, { note: step.userNote })
    : [expand(tpl, {}).trim(), step.userNote].filter(Boolean).join(' ');
  // A note always says whose it is: a wording that is nothing but {note} keeps the label.
  const bare = !expand(tpl, { note: '' }).trim();
  return '\n\n' + (bare ? expand(BUILTIN.note, { note: step.userNote }).trim() : text.replace(/^\s+/, ''));
}

/** The placeholders whose material is always sent, by wording: dropping one from the
 *  wording adds the material after it rather than leaving it out. */
const ALWAYS_SENT = {
  ask: ['question'], room_message: ['message'], 'room_message, room revealed': ['message'],
  reply: ['message'], 'reply, room revealed': ['message'], note: ['note'],
  restate: ['question'], 'restate, blind': ['question'],
  critique: ['other answers'], reconsider: ['other answers'], exchange: ['other answers'],
  revise: ['other answers'], 'revise, first sight': ['other answers'],
  synthesis: ['question', 'conversation'],
};

/** What one turn was sent, exactly as sent (C3): every message, system prompt first. */
function sentTo(conv, k, turn) {
  return messagesFor(conv, k, turn.seat, turn.frame);
}

/** The placeholders a template uses, in order of first appearance. */
function placeholdersOf(tpl) {
  return [...new Set([...String(tpl).matchAll(/\{([a-z][a-z ]*)\}/g)].map(m => m[1]))];
}

/** Placeholders the built-in wording of `key` uses that `text` has dropped. Dropping one
 *  is allowed (C4 asks for a warning, not a block): the material is simply not inserted. */
function missingPlaceholders(key, text) {
  const have = new Set(placeholdersOf(text));
  return placeholdersOf(BUILTIN[key] || '').filter(p => !have.has(p));
}

/** The room as a sentence, for the system prompt — built from who is seated. */
function roomRoster(team) {
  const names = team.map(id => SEAT[id].label);
  return names.length === 1 ? names[0]
    : names.slice(0, -1).join(', ') + ' and ' + names[names.length - 1];
}

/** Everything one seated model is sent for step k: its standing instructions, then each
 *  message it answered and each answer it gave, then this step's message. Failed turns
 *  are skipped (A7). The system prompt is the blind one until the room is revealed (A6). */
function messagesFor(conv, k, seat, frame, idx = itemIndex(conv)) {
  const step = conv.steps[k];
  if (step && step.kind === 'synth') return [{ role: 'user', content: synthesisContent(conv, k) }];
  const history = [];
  for (let i = 0; i < k; i++) {
    const st = conv.steps[i];
    if (st.kind === 'synth') continue;
    for (const t of st.turns) {
      if (t.seat === seat && t.ok) {
        history.push({ role: 'user', content: contentFor(conv, i, t, idx) },
                     { role: 'assistant', content: t.text });
      }
    }
  }
  const room = revealedBefore(conv, seat, k, idx) || showsAnotherModel(frame, seat, idx);
  const system = room
    ? expand(templateFor(conv, step, 'room'), { you: SEAT[seat].label, room: roomRoster(conv.team), date: conv.date })
    : expand(templateFor(conv, step, 'blind'), { date: conv.date });
  const turn = { frame };
  return [{ role: 'system', content: system }].concat(history,
    [{ role: 'user', content: contentFor(conv, k, turn, idx) }]);
}

/** The synthesizer gets fresh context and the whole record up to step k. Earlier
 *  syntheses are not part of it: each one reads the conversation, not the last reading. */
function synthesisContent(conv, k) {
  const step = conv.steps[k];
  const blocks = [];
  const spoke = new Set();
  for (const st of conv.steps.slice(0, k)) {
    if (st.kind === 'synth') continue;
    blocks.push(`===== ROUND: ${st.name} =====`);
    const said = received(st);               // a message no model received was not said
    if (st.kind === 'room' && said) blocks.push(`--- The person who asked the question, to the whole room ---\n${st.text}`);
    if (st.kind === 'reply' && said) blocks.push(`--- The person who asked the question, to ${SEAT[st.seat].label} alone ---\n${st.text}`);
    for (const t of okTurns(st)) {
      blocks.push(`--- ${SEAT[t.seat].label} ---\n${t.text.trim()}`);
      spoke.add(t.seat);
    }
  }
  const names = [...spoke].map(id => SEAT[id].label);
  const roster = names.length === 1 ? `One model, ${names[0]},`
    : `${names.length} models — ${names.slice(0, -1).join(', ')} and ${names.slice(-1)} —`;
  const missing = conv.team.filter(id => !spoke.has(id)).map(id => SEAT[id].label);
  const absent = missing.length
    ? ` ${missing.join(' and ')} ${missing.length > 1 ? 'were' : 'was'} seated but produced no ` +
      `usable answer in any round; do not attribute a position to ${missing.length > 1 ? 'them' : 'it'}.`
    : '';
  const tpl = templateFor(conv, step, 'synthesis');
  const vars = { roster, question: conv.question, absent, conversation: blocks.join('\n\n') };
  let out = expand(tpl, vars);
  const have = placeholdersOf(tpl);
  if (!have.includes('question')) out = out.replace(/\s+$/, '') + `\n\nThe question was: ${conv.question}`;
  if (!have.includes('conversation')) out = out.replace(/\s+$/, '') + '\n\n' + vars.conversation;
  return out + noteFor(conv, step);
}

/* ------------------------------------------------------------ transport ---- */
/**
 * One streaming request to one vendor. Resolves to {text, meta}; never rejects.
 * onDelta receives each token as it arrives so the page can paint while it thinks.
 * Unchanged from v1 except that the key is passed in rather than read from the page.
 */
async function streamOne(model, messages, onDelta, signal, key) {
  const t0 = performance.now();
  const meta = { model, ok: false, usage: null, finish: null, provider: null, citations: [] };
  let text = '';
  try {
    const res = await fetch(API, {
      method: 'POST',
      signal,
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${key}` },
      body: JSON.stringify({
        model, messages, max_tokens: MAX_TOKENS, stream: true,
        usage: { include: true },
        plugins: [{ id: 'web', max_results: 6 }],
      }),
    });
    meta.http = res.status;
    if (!res.ok) {
      let detail = `HTTP ${res.status}`;
      try {
        let body = await res.text();
        if (key && key.length >= 8) body = body.split(key).join('[your key]');   // before it is shortened
        meta.errorBody = body.slice(0, 1500);
        const j = JSON.parse(body);
        if (j.error) {
          detail = String(j.error.message || j.error.code || detail);
          meta.errorDetail = j.error;          // .metadata carries the provider's own words
        }
      } catch (_) { /* not JSON; the status and raw body are all we have */ }
      meta.error = detail;
      return { text, meta: finish(redactKey(meta, key), t0, text) };
    }

    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      // SSE frames are newline-delimited; the last fragment may be a partial line.
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line || line.startsWith(':')) continue;          // keepalive comment
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (payload === '[DONE]') continue;
        let chunk;
        try { chunk = JSON.parse(payload); } catch (_) {
          // A data event that is not JSON means part of the answer may be missing.
          if (!meta.error) meta.error = 'a damaged message in the answer stream';
          continue;
        }
        if (chunk.error) {
          meta.error = String(chunk.error.message || chunk.error.code || 'stream error');
          meta.errorDetail = chunk.error;
          meta.errorAfterChars = text.length;   // did it die mid-answer, or before starting?
          continue;
        }
        const ch = (chunk.choices || [])[0];
        if (ch) {
          const d = ch.delta || {};
          if (d.content) { text += d.content; onDelta(d.content); }
          if (ch.finish_reason) meta.finish = ch.finish_reason;
          const ann = d.annotations || (ch.message && ch.message.annotations) || [];
          for (const a of ann) {
            if (a.type === 'url_citation' && a.url_citation && a.url_citation.url) {
              meta.citations.push(a.url_citation.url);
            }
          }
        }
        if (chunk.usage) meta.usage = chunk.usage;
        if (chunk.provider) meta.provider = chunk.provider;
        if (chunk.model) meta.served = chunk.model;
      }
    }
  } catch (e) {
    meta.error = e.name === 'AbortError' ? 'stopped' : `${e.name}: ${e.message}`;
    meta.aborted = e.name === 'AbortError';
  }
  return { text, meta: finish(redactKey(meta, key), t0, text) };
}

/** A provider's error can echo the key it was sent. Errors are kept (for diagnostics, and in
 *  saved history), so the key is taken out of them first. */
function redactKey(meta, key) {
  if (!key || key.length < 8) return meta;
  const cut = v => (typeof v === 'string' ? v.split(key).join('[your key]') : v);
  meta.error = cut(meta.error);
  meta.errorBody = cut(meta.errorBody);
  if (meta.errorDetail) {
    try { meta.errorDetail = JSON.parse(cut(JSON.stringify(meta.errorDetail))); } catch (_) { meta.errorDetail = null; }
  }
  return meta;
}

const FAILED_FINISH = {
  error: 'the provider reported an error part-way through',
  content_filter: 'stopped by the provider\'s content filter',
};

function finish(meta, t0, text) {
  meta.latency = Math.round((performance.now() - t0) / 100) / 10;
  // A reply cut off at the ceiling is a partial failure. Silence — and half a thought —
  // must never read as a clean answer.
  if (text.trim() && meta.finish === 'length') meta.error = 'cut off at the token limit';
  // OpenRouter reports a provider failure or a refusal mid-answer as a finish reason, with
  // no separate error. The text before it is as partial as a cut-off one. (v1 missed this.)
  if (text.trim() && FAILED_FINISH[meta.finish] && !meta.error) meta.error = FAILED_FINISH[meta.finish];
  // No terminal signal means we do not know the answer is whole, so it is not one.
  if (text.trim() && !meta.finish && !meta.error) meta.error = 'stream ended without a completion signal';
  meta.ok = text.trim().length > 0 && meta.finish !== 'length' && !meta.error;
  return meta;
}

/* ------------------------------------------------------------ run a step ---- */
/**
 * Run one step and record it. hooks: { key, signal, onStep(step), onTurn(step, turn),
 * onDelta(step, turn, chunk), onTurnDone(step, turn) }. Every request is launched before
 * any returns, in seat order. Resolves to the finished step.
 */
async function runStep(conv, spec, hooks = {}) {
  const { step, sends } = planStep(conv, spec);
  const k = conv.steps.length;
  const idx = itemIndex(conv);
  conv.steps.push(step);
  if (hooks.onStep) hooks.onStep(step);
  await Promise.all(sends.map(({ seat, frame }) => {
    const turn = { id: nextId(conv, 't'), seat, model: SEAT[seat].model, frame, text: '', ok: false, pending: true, meta: null };
    step.turns.push(turn);
    if (hooks.onTurn) hooks.onTurn(step, turn);
    const messages = messagesFor(conv, k, seat, frame, idx);
    return streamOne(turn.model, messages, chunk => {
      turn.text += chunk;
      if (hooks.onDelta) hooks.onDelta(step, turn, chunk);
    }, hooks.signal, hooks.key).then(({ text, meta }) => {
      turn.text = text;
      turn.meta = meta;
      turn.ok = meta.ok;
      delete turn.pending;
      if (hooks.onTurnDone) hooks.onTurnDone(step, turn);
    });
  }));
  step.done = true;
  if (hooks.signal && hooks.signal.aborted) step.stopped = true;
  return step;
}

/* ------------------------------------------------------- money run out ----
 * OpenRouter refuses a request before it reaches a model when money runs out, and says
 * why in error.metadata.limit_source (its docs disagree on whether a key's own limit gives
 * 402 or 403, so the reason is read, not the status). Documented reasons:
 *   openrouter_credits          the account's balance cannot cover the request
 *   openrouter_key_limit        this key's own spending limit is used up
 *   openrouter_in_flight_budget too much spending already in flight: wait and retry
 * Any other limit_source is another budget (a workspace's or an organisation's).
 * https://openrouter.ai/docs/api-reference/limits (read 2026-12-15) */
function budgetProblem(meta) {
  if (!meta || meta.ok || meta.aborted) return null;
  const d = meta.errorDetail && typeof meta.errorDetail === 'object' ? meta.errorDetail : {};
  const md = d.metadata && typeof d.metadata === 'object' ? d.metadata : {};
  const src = typeof md.limit_source === 'string' ? md.limit_source : '';
  const message = typeof meta.error === 'string' && meta.error ? meta.error : typeof d.message === 'string' ? d.message : '';
  // A stream can carry its error inside a 200 response, so the error's own code counts first.
  const code = typeof d.code === 'number' ? d.code : meta.http;
  const money = v => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const facts = {
    limit: money(md.limit_usd), spent: money(md.spend_usd),
    resets: typeof md.resets_at === 'string' ? md.resets_at : null, message,
  };
  const as = kind => Object.assign({ kind }, facts);
  if (src === 'openrouter_key_limit') return as('key');
  if (src === 'openrouter_credits') return as('credits');
  if (src === 'openrouter_in_flight_budget') return as('busy');
  if (src) return as('budget');
  // No stated reason. A 402 is a lack of money, but OpenRouter's own wording ("Your account or
  // API key has insufficient credits") does not say whose: 'money' leaves that open.
  if (code === 402) return as(/budget limit exceeded \(key\)/i.test(message) ? 'key' : 'money');
  // A 403 is a budget only when it says so: "Rate limit exceeded" is not one.
  if (code === 403 && /\bbudget\b/i.test(message)) return as('budget');
  return null;
}

/** The most pressing money problem among a step's failed answers, or null. */
function stepBudgetProblem(step) {
  const order = ['credits', 'key', 'money', 'budget', 'busy'];
  const found = step.turns.map(t => (t.ok ? null : budgetProblem(t.meta))).filter(Boolean);
  found.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind));
  return found[0] || null;
}

/* ------------------------------------------------------------ try again ---- */

/** Try one failed answer again, alone. Only in the latest step: nothing after it can have
 *  been built on the gap, so the model is sent exactly what it was sent the first time, and
 *  the answer takes the failed one's place. What the failed attempt cost stays on the ledger. */
async function retryTurn(conv, k, turnId, hooks = {}) {
  const step = conv.steps[k];
  const turn = step && step.turns.find(t => t.id === turnId);
  if (!turn || turn.ok || turn.pending) throw new Error('only a failed answer can be tried again');
  if (k !== conv.steps.length - 1) throw new Error('only the latest step can be tried again');
  const messages = messagesFor(conv, k, turn.seat, turn.frame);
  // The failed attempt keeps what it cost and whether it showed the message arrived; its
  // text, being a failure, is never kept (A7).
  (turn.attempts || (turn.attempts = [])).push({ meta: turn.meta, received: showedReceipt(turn) });
  Object.assign(turn, { text: '', ok: false, pending: true, meta: null, model: SEAT[turn.seat].model });
  delete step.stopped;
  if (hooks.onTurn) hooks.onTurn(step, turn);
  const { text, meta } = await streamOne(turn.model, messages, chunk => {
    turn.text += chunk;
    if (hooks.onDelta) hooks.onDelta(step, turn, chunk);
  }, hooks.signal, hooks.key);
  turn.text = text;
  turn.meta = meta;
  turn.ok = meta.ok;
  delete turn.pending;
  if (hooks.signal && hooks.signal.aborted) step.stopped = true;
  if (hooks.onTurnDone) hooks.onTurnDone(step, turn);
  return turn;
}

/* ------------------------------------------------------------- estimates ----
 * What the next step will cost, worked out from what the conversation has cost so far. For
 * each model: the tokens it would be sent, plus what each of its requests has cost beyond the
 * page's own text (web search results are added to the prompt by OpenRouter), plus its
 * average answer, at the price per token it has been charged so far. An estimate, and
 * labelled as one: it can only be as good as the turns it learns from. */
function estimate(conv, spec) {
  const rates = {};
  conv.steps.forEach((st, k) => {
    for (const t of st.turns) {
      for (const meta of [t.meta].concat((t.attempts || []).map(a => a.meta))) {
        const u = meta && meta.usage;
        if (!u || !finite(u.cost) || !finite(u.total_tokens) || !u.total_tokens) continue;
        const r = rates[t.seat] || (rates[t.seat] = { cost: 0, tokens: 0, out: 0, outN: 0, extra: 0, extraN: 0 });
        r.cost += u.cost; r.tokens += u.total_tokens;
        if (finite(u.completion_tokens)) { r.out += u.completion_tokens; r.outN++; }
        if (finite(u.prompt_tokens) && t.frame) {
          const chars = messagesFor(conv, k, t.seat, t.frame).reduce((n, m) => n + m.content.length, 0);
          r.extra += Math.max(0, u.prompt_tokens - chars / 4); r.extraN++;
        }
      }
    }
  });
  const c = structuredClone(conv);
  const { step, sends } = planStep(c, spec);
  c.steps.push(step);
  let usd = 0, priced = 0;
  for (const s of sends) {
    const r = rates[s.seat];
    if (!r) continue;
    const chars = messagesFor(c, c.steps.length - 1, s.seat, s.frame).reduce((n, m) => n + m.content.length, 0);
    const tokens = chars / 4 + (r.extraN ? r.extra / r.extraN : 0) + (r.outN ? r.out / r.outN : 600);
    usd += tokens * (r.cost / r.tokens);
    priced++;
  }
  return { usd, models: sends.length, priced };
}

/** The step wordings a step would send if taken now, one per moment it covers: Revise
 *  says one thing to a model seeing the others for the first time and another to one
 *  that has. Worked out on a copy; the conversation is not touched. */
function promptsFor(conv, spec) {
  const { sends } = planStep(structuredClone(conv), spec);
  return [...new Set(sends.map(s => s.frame.prompt))];
}

/* -------------------------------------------------------------- choices ---- */

/** Seats with at least one successful answer outside the syntheses. */
function answeredSeats(conv) {
  const s = new Set();
  for (const st of conv.steps) if (st.kind !== 'synth') for (const t of okTurns(st)) s.add(t.seat);
  return s;
}

/** Which steps the next step bar offers, and which one is highlighted. The common path
 *  is Ask, Cross review, Revise, Synthesize (A11). */
function choices(conv) {
  const k = conv.steps.length;
  const answered = answeredSeats(conv).size;
  const review = answered >= 2 && conv.team.some(s => mayReview(conv, s, k));
  const revise = answered >= 2;
  const synth = answered >= 1;
  const avail = { review, revise, synth };
  // The path follows the last step for the whole room that is part of the conversation: a
  // follow-up no model received does not move it.
  const last = [...conv.steps].reverse().find(s => s.kind !== 'reply' && !(s.kind === 'room' && !received(s)));
  const path = ['review', 'revise', 'synth'];
  const from = !last ? -1 : { ask: 0, room: 0, review: 1, revise: 2, synth: 3 }[last.kind];
  let highlight = null;
  for (let i = from; i >= 0 && i < path.length; i++) if (avail[path[i]]) { highlight = path[i]; break; }
  // A closing word answers what was put to a model by name, so it needs a model that has
  // been in the room; before that it could only run as a first cross review.
  const closing = answered >= 2 && conv.team.some(s => revealedBefore(conv, s, k) && mayReview(conv, s, k));
  return { review, revise, synth, closing, room: !!askStep(conv), highlight };
}

/** The synthesizer: the user's pick if seated, else Claude if seated, else the first seat. */
function synthesizerFor(team, pick) {
  if (pick && team.includes(pick)) return pick;
  return team.includes(DEFAULT_SYNTHESIZER) ? DEFAULT_SYNTHESIZER : team[0];
}

/* ------------------------------------------------------------- Directed ---- */
const DIRECTED = [
  { kind: 'ask', name: 'Independent',
    note: 'Asked cold. No participant is told that anyone else is answering, or who — not just ' +
          "kept from the others' text, but unaware there is a room at all, so nobody can posture, " +
          'defer, or leave a gap for someone else to fill.' },
  { kind: 'review', instruction: 'critique', name: 'Critique',
    note: 'Each model now reads what the others said and responds. Web search stays on, so a ' +
          'shaky number can be checked rather than deferred to.' },
  { kind: 'review', instruction: 'reconsider', name: 'Reconsider',
    note: 'Where everyone stands after being argued with, what moved them, and what they still ' +
          'hold. Direct questions to a named participant are allowed here.' },
  { kind: 'review', instruction: 'exchange', name: 'Exchange',
    note: 'Questions put by name get answered, and each model says the one thing it wants the ' +
          'room to keep.' },
];

/**
 * Today's Deliberate run, as steps: four rounds and a synthesis without stopping.
 * Exits as v1 does, with one correction: it stops only when no model has answered
 * anything at all, since only then would the synthesis have nothing to read.
 * Returns 'done', 'stopped', 'short' (fewer than two answering) or 'failed'.
 */
async function runDirected(conv, hooks, synthSeat, onNotice = () => {}, instructions, oneOff = {}) {
  let outcome = 'done';
  // Saved defaults go with every round. An edit for the next step goes with the first round
  // that sends that wording, and the rounds after it go back to the defaults (C4).
  const left = Object.assign({}, oneOff);
  const wordingNow = () => Object.assign({}, instructions, left);
  const usedUp = step => { for (const k of Object.keys(step.sent || {})) delete left[k]; };
  for (let i = 0; i < DIRECTED.length; i++) {
    if (i > 0 && !conv.team.some(s => mayReview(conv, s, conv.steps.length))) { outcome = 'short'; break; }
    const step = await runStep(conv, Object.assign({ instructions: wordingNow() }, DIRECTED[i]), hooks);
    usedUp(step);
    if (step.stopped) return 'stopped';
    const ok = okTurns(step).length;
    if (answeredSeats(conv).size === 0) {
      onNotice('failed', step);
      return 'failed';
    }
    if (ok < 2 && i + 1 < DIRECTED.length) { onNotice('short', step); outcome = 'short'; break; }
  }
  const step = await runStep(conv, { kind: 'synth', seat: synthesizerFor(conv.team, synthSeat), instructions: wordingNow() }, hooks);
  return step.stopped ? 'stopped' : outcome;
}

/* ------------------------------------------------------------- accounts ---- */

/** Cost and counts for the whole conversation. OpenRouter bills a failed or truncated
 *  turn in full, so money counts every turn; the turn count counts usable answers. */
function ledger(conv) {
  const per = {}, tot = { turns: 0, tokens: 0, cost: 0, cites: 0 };
  for (const st of conv.steps) for (const t of st.turns) {
    const p = per[t.seat] || (per[t.seat] = { tokens: 0, cost: 0, cites: 0, turns: 0 });
    if (t.ok) { p.turns++; tot.turns++; }
    // A turn tried again keeps what its failed attempts cost: OpenRouter billed them.
    for (const meta of [t.meta].concat((t.attempts || []).map(a => a.meta))) {
      if (!meta) continue;
      const u = meta.usage || {};
      // Usage comes from response metadata: count it only when it is a real number.
      const tokens = finite(u.total_tokens), cost = finite(u.cost);
      const cites = meta === t.meta && Array.isArray(meta.citations) ? meta.citations.length : 0;
      p.tokens += tokens; tot.tokens += tokens;
      p.cost += cost;     tot.cost += cost;
      p.cites += cites;   tot.cites += cites;
    }
  }
  return { per, tot };
}
const finite = v => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/** A synthesis ends with a CONFIDENCE line. Only that last line counts: a score quoted
 *  earlier in the text is part of the answer, not the synthesizer's own. */
function splitConfidence(text) {
  const m = text.match(/\n*CONFIDENCE:\s*(\d*\.?\d+)\s*$/);
  const clean = m ? text.slice(0, m.index) : text;
  const v = m ? parseFloat(m[1]) : NaN;
  return { clean, confidence: Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : null };
}

/* ------------------------------------------------------------ rendering ----
 * Model text is attacker-influenced: a model is given web search, so a poisoned page it
 * reads can dictate what it writes, citations included. Everything a model or the user
 * wrote reaches the page through esc, safeUrl and fmt, or through textContent.
 * test/xss.mjs runs these three functions, as shipped, against the audit's payloads.
 */
function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/* Only absolute http(s) URLs are allowed to reach an href — javascript:, data: and
 * vbscript: render as plain text. */
function safeUrl(u) {
  try {
    const p = new URL(u).protocol;
    return p === 'https:' || p === 'http:';
  } catch (_) { return false; }
}
function fmt(t) {
  let h = esc(t);
  h = h.replace(/\[\[(\d+)\]\]\((\S+?)\)/g,
    (_, n, u) => safeUrl(u)
      ? `<sup class="cite"><a href="${u}" target="_blank" rel="noopener noreferrer">${n}</a></sup>`
      : '');
  h = h.replace(/\(\[([^\]]+)\]\((\S+?)\)\)/g,
    (_, l, u) => safeUrl(u)
      ? `<sup class="cite"><a href="${u}" target="_blank" rel="noopener noreferrer">${l.replace(/^www\./, '').split('.')[0]}</a></sup>`
      : '');
  h = h.replace(/\[([^\]]+)\]\((\S+?)\)/g,
    (_, l, u) => safeUrl(u)
      ? `<a href="${u}" target="_blank" rel="noopener noreferrer">${l}</a>`
      : l);
  h = h.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  h = h.replace(/(^|[\s(])\*([^*\n]+)\*/g, '$1<em>$2</em>');
  return h.split(/\n{2,}/).filter(p => p.trim()).map(p => `<p>${p.replace(/\n/g, ' ')}</p>`).join('');
}
const num = n => (typeof n === 'number' && Number.isFinite(n) ? n.toLocaleString('en-US') : '—');

function metaLine(m) {
  const bits = [];
  if (m.latency) bits.push(`${m.latency}s`);
  if (m.usage && m.usage.total_tokens) bits.push(`${num(m.usage.total_tokens)} tok`);
  const c = Array.isArray(m.citations) ? m.citations.length : 0;
  bits.push(c ? `${c} source${c === 1 ? '' : 's'}` : 'no sources');
  if (m.usage && typeof m.usage.cost === 'number') bits.push(`$${m.usage.cost.toFixed(3)}`);
  return bits.join('  ·  ');
}

/** Who a synthesis is by: just the model, true whoever picked it and whenever. */
function synthByLine(seat) {
  return `Synthesized by ${SEAT[seat].label}.`;
}

/**
 * The whole conversation as one standalone, inert HTML file: the same stylesheet, no
 * script, and a policy of its own that forbids script and fetching, because the
 * response headers that protect the live page do not follow the file to disk.
 */
function transcriptHtml(conv, css) {
  const { tot } = ledger(conv);
  const head =
    `<!doctype html><html lang="en"><head><meta charset="utf-8">` +
    `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; ` +
    `style-src 'unsafe-inline'; img-src data:; form-action 'none'; base-uri 'none'">` +
    `<meta name="referrer" content="no-referrer">` +
    `<meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<title>Room of Models — ${esc(conv.question.slice(0, 70))}</title><style>${css}` +
    `.turn.live .turn-body::after{display:none}@media print{.turn,.tp{break-inside:avoid}}` +
    // The page's own layout reserves room for its history panel; the file has none.
    `body{padding-left:0!important}.history,.hist-scrim{display:none!important}` +
    `</style></head><body><div class="shell">`;
  const roomSteps = conv.steps.filter(s => s.kind !== 'reply');
  // The file says only what happened: how many rounds of argument actually produced an answer.
  const argued = conv.steps.filter(s => (s.kind === 'review' || s.kind === 'revise') && okTurns(s).length).length;
  const parts = [head];
  parts.push(`<header class="mast"><div class="mast-top"><div class="wordmark"><b>Room of Models</b></div>` +
    `<div class="stamp">${esc(conv.date)}</div></div>` +
    `<p class="kicker">One question · ${conv.team.length} vendors · ${roomSteps.length} step${roomSteps.length === 1 ? '' : 's'}</p>` +
    `<h1>${esc(conv.question)}</h1>` +
    `<p class="standfirst">Each model was asked alone first, with no sight of the others. ` +
    (conv.mode === 'directed'
      ? (argued > 1 ? 'Then they read each other and argued, round after round, without stopping. '
        : argued === 1 ? 'Then they read each other and argued. ' : '')
      : 'Every step after that was chosen by the person asking. ') +
    `Nothing below was edited or reordered. The disagreements are the point.</p>` +
    `<div class="seats">${conv.team.map(id =>
      `<span class="seat-chip seat-${id}"><span class="dot"></span><span class="who">${SEAT[id].short}</span>` +
      `<span class="vendor">${SEAT[id].vendor}</span></span>`).join('')}</div></header><main>`);

  // C7: a step sent with wording other than the built-in says so, here as on the page.
  const editedMark = st => (editedKeys(st).length ? ' <span class="edited">edited instructions</span>' : '');
  const noteHtml = st => (st.userNote ? `<div class="said"><span class="said-who">Your note for this step</span>` +
    `<div class="said-body">${esc(st.userNote)}</div></div>` : '');
  const threadOf = rootId => conv.steps.filter(s => s.kind === 'reply' && s.parent === rootId);
  const turnHtml = (t, cls = '') => t.ok
    ? `<article class="turn seat-${t.seat}${cls}"><div class="turn-head">` +
      `<span class="turn-who">${esc(SEAT[t.seat].label)}</span>` +
      `<span class="turn-meta">${esc(metaLine(t.meta))}</span></div>` +
      `<div class="turn-body">${fmt(t.text)}</div>${threadHtml(t.id)}</article>`
    : `<article class="turn failed seat-${t.seat}${cls}"><div class="turn-head">` +
      `<span class="turn-who">${esc(SEAT[t.seat].label)}</span><span class="turn-meta">` +
      `did not finish — ${esc((t.meta && t.meta.error) || 'no answer')}</span></div></article>`;
  function threadHtml(rootId) {
    const replies = threadOf(rootId);
    if (!replies.length) return '';
    return `<div class="thread">${replies.map(r =>
      `<div class="said${received(r) ? '' : ' unreceived'}"><span class="said-who">You, to ${esc(SEAT[r.seat].short)} alone${received(r) ? '' : ' — no answer; left out of the conversation'}${editedMark(r)}</span>` +
      `<div class="said-body">${esc(r.text)}</div></div>` +
      r.turns.map(t => turnHtml(t, ' in-thread')).join('')).join('')}</div>`;
  }

  // Numbered like the page: every step for the whole room except syntheses.
  let n = 0;
  for (const st of roomSteps) {
    if (st.kind !== 'synth') n++;
    if (st.kind === 'synth') {
      const t = st.turns[0];
      if (!t || !t.ok) {
        parts.push(`<div class="synth"><div class="by">${esc(SEAT[st.seat].label)}${editedMark(st)}</div>${noteHtml(st)}` +
          `<p class="turn-status">This synthesis did not finish — ${esc((t && t.meta && t.meta.error) || 'no answer')}.</p></div>`);
        continue;
      }
      const { clean, confidence } = splitConfidence(t.text);
      parts.push(`<div class="synth"><div class="by">${esc(synthByLine(st.seat))}${editedMark(st)}</div>${noteHtml(st)}` +
        `<h2>The strongest answer the room can support</h2><div class="synth-body">${fmt(clean)}</div>` +
        (confidence == null ? '' :
          `<div class="conf"><span class="conf-label">Stated confidence</span>` +
          `<span class="conf-bar"><span class="conf-fill" style="width:${confidence * 100}%"></span></span>` +
          `<span class="conf-num">${confidence.toFixed(2)}</span></div>`) + `</div>`);
      continue;
    }
    parts.push(`<section class="round"><div class="round-head"><span class="round-num">${String(n).padStart(2, '0')}</span>` +
      `<h3 class="round-name">${esc(st.name)}</h3>${editedMark(st)}<span class="round-rule"></span></div>` +
      (st.note ? `<p class="round-note">${esc(st.note)}</p>` : '') +
      (st.kind === 'room' ? `<div class="said${received(st) ? '' : ' unreceived'}"><span class="said-who">You, to the whole room${received(st) ? '' : ' — no model answered; left out of the conversation'}</span>` +
        `<div class="said-body">${esc(st.text)}</div></div>` : '') + noteHtml(st));
    for (const t of st.turns) parts.push(turnHtml(t));
    parts.push('</section>');
  }

  parts.push(`</main><footer><span>Produced by Room of Models in a browser tab. ${tot.turns} turns, ` +
    `${num(tot.tokens)} tokens, ${tot.cites} web sources, $${tot.cost.toFixed(2)} billed by OpenRouter. ` +
    `Every answer is a real API call to the named vendor; any factual claims are the models' own.` +
    `</span><span><code>${esc(conv.date)}</code></span></footer></div></body></html>`);
  return parts.join('\n');
}

/* ------------------------------------------------------------- exports ---- */
const Engine = {
  API, MAX_TOKENS, FORMAT, SEATS, SEAT, DEFAULT_SYNTHESIZER, BUILTIN, STEP_NAMES, DIRECTED,
  expand, templateFor, editedKeys, isBuiltin, promptsFor, sentTo, placeholdersOf, missingPlaceholders, ALWAYS_SENT,
  newConversation, itemsBefore, seenBy, revealedBefore, unreadFor,
  planStep, contentFor, messagesFor, synthesisContent, roomRoster, streamOne, finish,
  runStep, runDirected, received, retryTurn, estimate, budgetProblem, stepBudgetProblem, choices, synthesizerFor, answeredSeats, ledger, splitConfidence,
  esc, safeUrl, fmt, num, metaLine, synthByLine, transcriptHtml,
};
if (typeof module === 'object' && module.exports) module.exports = Engine;
