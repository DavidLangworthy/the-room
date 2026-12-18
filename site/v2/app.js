/* Room of Models, version 2 — the page.
 *
 * This file draws the conversation record and asks the engine (engine.js) to run steps.
 * It never decides what a model is sent; the engine works that out from the record.
 * Every piece of text a model or the user wrote reaches the page through Engine.fmt
 * (which escapes it) or through textContent.
 */
'use strict';

const E = Engine;
const LS_KEY = 'clock.openrouter.key';
const LS_TEAM = 'clock.team';
const LS_SYNTH = 'clock.synthesizer';
const LS_INSTR = 'clock.instructions';   // the user's saved default wording, by key

const $ = id => document.getElementById(id);
const state = {
  key: '',
  remembered: false,
  mode: 'converse',
  team: E.SEATS.map(s => s.id),
  synthPick: null,      // the user's choice of synthesizer, remembered in this browser
  conv: null,
  controller: null,
  busy: false,
  defaults: {},         // saved default wording (C4 "save as my default"), by key
  pending: {},          // wording edited for the next step only (C4)
  store: null,          // the history store (history.js); settings live there too
  historyOk: false,     // false when this browser will not keep anything
  private: false,       // the Private switch: new conversations are not saved (D11)
  historyReady: null,   // settles once the saved settings (Private above all) are loaded
  nav: 0,               // bumped by every change of conversation, so a late read cannot win
  retained: null,       // { step, text }: a note or message kept in the box after nobody answered
  keyInfo: null,        // { limit, remaining, usage, reset } for the key, from OpenRouter
};

const NOTES = {
  ask: E.DIRECTED[0].note,
  critique: E.DIRECTED[1].note,
  reconsider: E.DIRECTED[2].note,
  exchange: E.DIRECTED[3].note,
  revise: 'Each model reads what the others have said since it last looked and rewrites its own ' +
          'answer. The earlier answers stay where they are.',
  room: 'Your message went to every model, and each answers it alone. None of them sees another\'s ' +
        'reply until the next cross review or revise.',
};

const VERBS = {
  ask: 'Asking the room', review: 'Comparing perspectives', revise: 'Revising',
  room: 'Asking the room', reply: 'Waiting for a reply', synth: 'Building the synthesis',
};

/* ------------------------------------------------------------ drawing ---- */
const stepEls = new Map();   // step id -> { root, turns }
const turnEls = new Map();   // turn id -> { root, body, meta, acts, thread }

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

/** A message the user typed, shown as said to someone. Plain text, never markup. */
function saidEl(who, text) {
  const d = el('div', 'said');
  d.append(el('span', 'said-who', who), el('div', 'said-body', text));
  return d;
}

function roomNumber(step) {
  return state.conv.steps.filter(s => s.kind !== 'reply' && s.kind !== 'synth')
    .findIndex(s => s.id === step.id) + 1;
}

function drawStep(step) {
  // A new step: answers in earlier steps can no longer be tried again.
  document.querySelectorAll('.retry-b, .notice-acts .btn-quiet').forEach(b => b.remove());
  if (step.kind === 'reply') {
    const host = turnEls.get(step.parent);
    const box = host ? host.thread : $('steps');
    const said = saidEl(`You, to ${E.SEAT[step.seat].short} alone`, step.text);
    if (E.editedKeys(step).length) said.firstChild.appendChild(el('span', 'edited', 'edited instructions'));
    box.appendChild(said);
    stepEls.set(step.id, { root: box, turns: box, said });
    return;
  }
  if (step.kind === 'synth') {
    const box = el('div', 'synth live');
    const by = el('div', 'by', E.synthByLine(step.seat));
    by.append(...stepMarks(step));
    const h = el('h2', null, 'The strongest answer the room can support');
    const body = el('div', 'synth-body');
    box.append(by);
    if (step.userNote) box.appendChild(saidEl('Your note for this step', step.userNote));
    box.append(h, body);
    $('steps').appendChild(box);
    stepEls.set(step.id, { root: box, turns: box, synthBody: body });
    return;
  }
  const sec = el('section', 'round');
  sec.dataset.step = step.id;
  const head = el('div', 'round-head');
  head.append(el('span', 'round-num', String(roomNumber(step)).padStart(2, '0')),
              el('h3', 'round-name', step.name), ...stepMarks(step), el('span', 'round-rule'));
  sec.appendChild(head);
  if (step.note) sec.appendChild(el('p', 'round-note', step.note));
  const said = step.kind === 'room' ? saidEl('You, to the whole room', step.text) : null;
  if (said) sec.appendChild(said);
  if (step.userNote) sec.appendChild(saidEl('Your note for this step', step.userNote));
  $('steps').appendChild(sec);
  stepEls.set(step.id, { root: sec, turns: sec, said });
}

/** The quiet controls on a step header: an "edited instructions" mark when the wording
 *  was not the built-in text (C7), and the Instructions link (C1). */
function stepMarks(step) {
  const out = [];
  if (E.editedKeys(step).length) out.push(el('span', 'edited', 'edited instructions'));
  const link = el('button', 'linkish instr-link', 'Instructions');
  link.type = 'button';
  link.addEventListener('click', () => openInstrView(step.id));
  out.push(link);
  return out;
}

function drawTurn(step, turn) {
  const host = stepEls.get(step.id);
  if (step.kind === 'synth') {
    turnEls.set(turn.id, { root: host.root, body: host.synthBody });
    return;
  }
  const a = el('article', `turn live seat-${turn.seat}${step.kind === 'reply' ? ' in-thread' : ''}`);
  a.dataset.turn = turn.id;
  const head = el('div', 'turn-head');
  const meta = el('span', 'turn-meta');
  head.append(el('span', 'turn-who', E.SEAT[turn.seat].label), meta);
  const body = el('div', 'turn-body');
  const acts = el('div', 'turn-acts');
  const thread = el('div', 'thread');
  a.append(head, body, acts);
  if (step.kind !== 'reply') a.appendChild(thread);
  host.turns.appendChild(a);
  turnEls.set(turn.id, { root: a, body, meta, acts, thread: step.kind === 'reply' ? host.turns : thread });
}

function paintTurn(step, turn) {
  const t = turnEls.get(turn.id);
  if (!t) return;
  if (step.kind === 'synth') return paintSynth(step, turn);
  t.root.classList.remove('live');
  t.meta.textContent = E.metaLine(turn.meta);
  if (turn.ok) {
    t.body.innerHTML = E.fmt(turn.text);
    const reply = el('button', 'linkish reply-b', 'Reply');
    reply.type = 'button';
    reply.setAttribute('aria-label', `Reply to ${E.SEAT[turn.seat].short} alone`);
    // A reply in a thread continues that thread, under the answer it started from.
    reply.addEventListener('click', () => openReply(turn.seat, step.kind === 'reply' ? step.parent : turn.id));
    t.acts.appendChild(reply);
  }
  // A reply has no step header, so its own turn carries the link to what was sent (C3).
  if (step.kind === 'reply') {
    const sent = el('button', 'linkish reply-b', 'What it was sent');
    sent.type = 'button';
    sent.addEventListener('click', () => openInstrView(step.id, turn.id));
    t.acts.appendChild(sent);
  }
  if (!turn.ok && isLatest(step)) t.acts.appendChild(retryButton(step, turn));
  if (!turn.ok) {
    t.root.classList.add('failed');
    t.body.innerHTML = turn.text.trim() ? E.fmt(turn.text) : '';
    const why = turn.meta.aborted ? 'stopped' : (turn.meta.error || 'no answer');
    t.meta.textContent = '';
    t.meta.appendChild(el('span', 'turn-status', `${E.SEAT[turn.seat].short} did not finish this step — ${why}`));
  }
}

function paintSynth(step, turn) {
  const host = stepEls.get(step.id);
  host.root.classList.remove('live');
  if (!turn.ok) {
    const { clean } = E.splitConfidence(turn.text);
    host.synthBody.innerHTML = clean.trim() ? E.fmt(clean) : '';
    host.synthBody.appendChild(el('p', 'turn-status',
      `This synthesis did not finish — ${turn.meta.error || 'no answer'}. What you see above, if anything, is partial.`));
    if (isLatest(step)) host.synthBody.appendChild(retryButton(step, turn));
    return;
  }
  const { clean, confidence } = E.splitConfidence(turn.text);
  host.synthBody.innerHTML = E.fmt(clean);
  if (confidence != null) {
    const c = el('div', 'conf');
    const bar = el('span', 'conf-bar');
    const fill = el('span', 'conf-fill');
    fill.style.width = `${confidence * 100}%`;
    bar.appendChild(fill);
    c.append(el('span', 'conf-label', 'Stated confidence'), bar, el('span', 'conf-num', confidence.toFixed(2)));
    host.root.appendChild(c);
  }
}

const isLatest = step => !!state.conv && state.conv.steps[state.conv.steps.length - 1] === step;

/** "Try again" on a failed answer in the latest step: that one model, sent exactly what it
 *  was sent before. Only the latest step, because nothing after it can rest on the gap. */
function retryButton(step, turn) {
  const b = el('button', 'linkish retry-b', 'Try again');
  b.type = 'button';
  b.disabled = state.busy;
  b.setAttribute('aria-label', `Try ${E.SEAT[turn.seat].short} again`);
  b.addEventListener('click', () => retry(step, turn));
  return b;
}

async function retry(step, turn) {
  if (state.busy || !state.conv) return;
  if (!state.key) { openKey('Connect to OpenRouter first, then press Try again.'); return; }
  const k = state.conv.steps.indexOf(step);
  state.busy = true;
  state.controller = new AbortController();
  $('stop').disabled = false;
  paintNext(); setKeepable();
  try {
    const h = hooks();
    h.onTurn = () => resetTurn(step, turn);   // only this answer gives way to the new attempt
    await E.retryTurn(state.conv, k, turn.id, h);
    clearRetained(step);                  // once any model received it, it has gone out
  } catch (e) {
    notice(`<b>That answer could not be tried again.</b> ${E.esc(e.message)}`);
  } finally {
    estimateKey = '';
    if (!turn.ok) afterStep(step);        // still failing: say why again
    finishWork(step.stopped);
  }
}

/** The note or message kept for a step has gone out once a model answered it: it leaves
 *  the box, unless the user has changed it since. */
function clearRetained(step) {
  const r = state.retained;
  if (E.received(step) && r && state.conv && r.conv === state.conv.id && r.step === step.id && $('say').value.trim() === r.text) {
    $('say').value = '';
    state.retained = null;
    openSay(false);
  }
}

/** Try again, together, every answer in the latest step that OpenRouter turned away for money. */
async function retryAll(step) {
  if (state.busy || !state.conv || !isLatest(step)) return;
  if (!state.key) { openKey('Connect to OpenRouter first, then press Try again.'); return; }
  const k = state.conv.steps.indexOf(step);
  const failed = step.turns.filter(t => !t.ok && !t.pending && E.budgetProblem(t.meta));
  if (!failed.length) return;
  state.busy = true;
  state.controller = new AbortController();
  $('stop').disabled = false;
  paintNext(); setKeepable();
  try {
    const h = hooks();
    h.onTurn = (st, t) => resetTurn(st, t);
    await Promise.all(failed.map(t => E.retryTurn(state.conv, k, t.id, h).catch(() => {})));
    clearRetained(step);
  } finally {
    estimateKey = '';
    afterStep(step);
    finishWork(step.stopped);
  }
}

/** Put one answer back to "arriving", leaving the rest of the page (drafts, notices) alone. */
function resetTurn(step, turn) {
  const t = turnEls.get(turn.id);
  if (!t) return;
  if (step.kind === 'synth') {
    const host = stepEls.get(step.id);
    host.root.classList.add('live');
    host.synthBody.textContent = '';
    host.root.querySelectorAll(':scope > .conf, :scope > .notice').forEach(n => n.remove());
    return;
  }
  t.root.className = `turn live seat-${turn.seat}${step.kind === 'reply' ? ' in-thread' : ''}`;
  t.body.textContent = '';
  t.meta.textContent = '';
  t.acts.textContent = '';
  const box = stepEls.get(step.id);
  if (box && box.root) box.root.querySelectorAll(':scope > .notice').forEach(n => n.remove());
}

function notice(html, parent) {
  const d = el('div', 'notice');
  d.innerHTML = html;            // callers pass only fixed text and escaped seat names
  (parent || $('steps')).appendChild(d);
}

function afterStep(step) {
  // A message no model received is marked on the page, as in the download: it is kept to
  // be read, but it is not part of the conversation the models see.
  const host = stepEls.get(step.id);
  if (host && host.said && !step.turns.some(t => t.pending)) {
    const mark = host.said.querySelector('.unreceived-note');
    if (!E.received(step) && !mark) {
      host.said.classList.add('unreceived');
      host.said.firstChild.appendChild(el('span', 'unreceived-note', step.kind === 'room'
        ? ' — no model answered; left out of the conversation' : ' — no answer; left out of the conversation'));
    } else if (E.received(step) && mark) {        // tried again, and now a model has it
      host.said.classList.remove('unreceived');
      mark.remove();
    }
  }
  if (step.stopped) return;
  const failed = step.turns.filter(t => !t.ok);
  const ok = step.turns.length - failed.length;
  if (!failed.length) return;
  const where = stepEls.get(step.id).root;
  const names = failed.map(t => E.esc(E.SEAT[t.seat].short));
  const diag = '<button class="linkish diag" type="button">Copy diagnostics</button>';
  // Money ran out: say which, where to fix it, and offer to try every failed answer again.
  const money = E.stepBudgetProblem(step);
  if (money) {
    const hit = failed.filter(t => E.budgetProblem(t.meta));
    const many = hit.length > 1;
    const latest = isLatest(step);
    const them = many ? 'these requests' : 'this request';
    const who = hit.map(t => E.esc(E.SEAT[t.seat].short)).join(', ').replace(/, ([^,]*)$/, ' and $1');
    const turned = `OpenRouter turned away the request${many ? 's' : ''} for ${who} before ${many ? 'they' : 'it'} reached a model.`;
    const again = latest ? `<button class="btn-quiet sm retry-all" type="button" data-step="${E.esc(step.id)}">` +
      `${many ? 'Try them again' : 'Try again'}</button>` : '';
    const link = (href, text) => latest ? `<a class="btn-quiet sm" href="${href}" target="_blank" rel="noopener noreferrer">${text}</a>` : '';
    const raise = latest ? `<button class="btn-quiet sm budget-reconnect" type="button" data-limit="${money.limit != null ? money.limit : ''}">Raise the limit</button>` : '';
    const used = money.limit != null && money.spent != null ? ` ($${money.spent.toFixed(2)} of $${money.limit.toFixed(2)} used)` : '';
    const credits = link('https://openrouter.ai/settings/credits', 'Add credits at OpenRouter');
    const say = {
      credits: [`<b>The OpenRouter account ran out of credits.</b> ${turned} Add credits, then try again.`, credits],
      key: [`<b>The key reached its spending limit${used}.</b> ${turned} Raise the limit, then try again.`, raise],
      money: [`<b>OpenRouter said there was not enough credit for ${them}.</b> ${turned} Either the account’s ` +
        `credits or this key’s spending limit ran out: add credits, or raise the limit, then try again.`, credits + raise],
      budget: [`<b>A spending limit on the OpenRouter account stopped ${them}.</b> OpenRouter said: “${E.esc(money.message)}”`,
        link('https://openrouter.ai/settings/keys', 'Open OpenRouter')],
      busy: [`<b>OpenRouter was still busy with other requests.</b> Wait a few seconds, then try again.`, ''],
    }[money.kind];
    notice(`<p>${say[0]}</p><div class="notice-acts">${say[1]}${again}${diag}</div>`, where);
    return;
  }
  if ((step.kind === 'reply' || step.kind === 'room') && !E.received(step)) {
    notice(`<b>No model answered this message.</b> It is left out of what the models see next; your ` +
      `words are still in the box to send again. ${diag}`, where);
  } else if (step.kind === 'synth' || step.kind === 'reply') {
    notice(`<b>${names[0]} did not answer.</b> You can try the step again. ${diag}`, where);
  } else if (ok > 0) {
    notice(`<b>${names.join(' and ')} ${names.length > 1 ? 'were' : 'was'} unavailable for this step.</b> ` +
      `The room carried on with ${ok} participant${ok === 1 ? '' : 's'}. ${failed.length > 1 ? 'They' : 'It'} will ` +
      `be shown what ${failed.length > 1 ? 'they' : 'it'} missed at the next cross review. ${diag}`, where);
  } else {
    notice(`<b>Every model failed this step.</b> ${diag}`, where);
  }
}

function paintLedger() {
  const { per, tot } = E.ledger(state.conv);
  const box = $('ledger');
  box.hidden = false;
  box.innerHTML =
    `<span><b>${tot.turns}</b> turns</span><span><b>${E.num(tot.tokens)}</b> tokens</span>` +
    `<span><b>${tot.cites}</b> sources</span><span><b>$${tot.cost.toFixed(2)}</b> billed by OpenRouter</span>` +
    E.SEATS.filter(s => per[s.id]).map(s =>
      `<span>${E.esc(s.short)} <b>$${per[s.id].cost.toFixed(2)}</b></span>`).join('') +
    (keyLeft() != null ? `<span><b>${dollars(keyLeft())}</b> left on this key</span>` : '');
}

/** Draw a whole conversation from its record. Used for a fresh run as it happens and,
 *  from release 3, for a reopened one. */
function drawAll(conv) {
  stepEls.clear(); turnEls.clear();
  $('steps').textContent = '';
  for (const step of conv.steps) {
    drawStep(step);
    for (const t of step.turns) { drawTurn(step, t); if (!t.pending) paintTurn(step, t); }
    afterStep(step);
  }
}

/* ------------------------------------------------------- the next step ---- */
function paintNext() {
  const conv = state.conv;
  const bar = $('next');
  if (!conv || !conv.steps.some(s => s.done)) { bar.hidden = true; return; }
  bar.hidden = false;
  const ch = E.choices(conv);
  const set = (id, on, key) => {
    const b = $(id);
    b.disabled = state.busy || !on;
    b.classList.toggle('on', !state.busy && ch.highlight === key);
    b.parentElement.classList.toggle('on', !state.busy && ch.highlight === key);
  };
  set('do-review', ch.review, 'review');
  set('do-revise', ch.revise, 'revise');
  set('do-synth', ch.synth, 'synth');
  $('do-room').disabled = state.busy || !$('say').value.trim();
  if ($('say').value.trim()) openSay(true);
  $('do-send').disabled = state.busy;
  $('say-hint').hidden = !$('say').value.trim() || !(ch.review || ch.revise || ch.synth);
  $('open-instr').disabled = state.busy;
  document.querySelectorAll('.step-say').forEach(b => { b.disabled = state.busy; });
  paintPending();
  $('say').disabled = state.busy;
  $('synth-seat').disabled = state.busy || !ch.synth;
  const names = { review: 'Cross review', revise: 'Revise', synth: 'Synthesize' };
  $('next-label').textContent = state.busy ? 'Working…'
    : ch.highlight ? `Next on the common path: ${names[ch.highlight]}. Or choose anything below.`
    : 'What next? Ask a follow-up, reply to one model, or run any step again.';
  document.querySelectorAll('.reply-b, .reply-form .btn-solid, .retry-b').forEach(b => { b.disabled = state.busy; });
  paintEstimates(ch);
}

/** What each step on the bar would cost, from what each model has cost so far. Worked out
 *  only when the conversation or the wording changes, not on every keystroke. */
let estimateKey = '', estimateCache = {};
const money = v => (v < 0.01 ? 'under $0.01' : '$' + v.toFixed(2));
let estimateTimer = 0;
function paintEstimates(ch) {
  const conv = state.conv;
  if (!conv || state.busy) return;
  // The same inputs the steps would send: the wording, and what is in the box as a note or a
  // follow-up. Worked out a moment after typing stops, not on every keystroke.
  const say = $('say').value.trim();
  const seat = $('synth-seat').value;
  const ins = Object.assign(nextDefaults(), (state.pendingFor || 'ask') === conv.id ? state.pending : {});
  const turns = conv.steps.flatMap(st => st.turns);
  const key = [conv.id, conv.steps.length, turns.filter(t => !t.pending).length, turns.filter(t => t.ok).length,
    turns.reduce((n, t) => n + (t.attempts || []).length, 0), seat, ch.review, ch.revise, ch.synth, ch.closing,
    say, JSON.stringify(ins)].join('|');
  if (key === estimateKey) return showEstimates();
  clearTimeout(estimateTimer);
  estimateTimer = setTimeout(() => {
    if (state.busy || state.conv !== conv) return;
    estimateKey = key;
    const note = say ? { userNote: say } : {};
    const est = spec => { try { return E.estimate(conv, Object.assign({ instructions: ins }, spec)); } catch (_) { return null; } };
    estimateCache = {
      'do-review': ch.review ? est(Object.assign({ kind: 'review' }, note)) : null,
      'do-revise': ch.revise ? est(Object.assign({ kind: 'revise' }, note)) : null,
      'do-synth': ch.synth && seat ? est(Object.assign({ kind: 'synth', seat }, note)) : null,
      'do-room': say ? est({ kind: 'room', text: say }) : null,
      'do-send': say ? est({ kind: 'room', text: say }) : null,
    };
    showEstimates();
  }, say ? 300 : 0);
}
const priceText = e => (e && e.priced ? `${e.usd < 0.01 ? 'under $0.01' : 'about ' + money(e.usd)}${e.priced < e.models ? ' or more' : ''}` : '');
/** What each choice does, for its tooltip. */
const STEP_SAYS = {
  'do-review': 'Each model reads the others’ answers and responds.',
  'do-revise': 'Each model rewrites its own answer.',
  'do-synth': 'One model combines everything into a single answer.',
  'do-send': 'Ask every model a follow-up question, or tell them something.',
  'do-room': 'Ask every model this.',
};
/** The cost is a rough guess from what each model has cost so far: how long the answers
 *  run decides the real figure, so it stays in the tooltip, never on the button. */
function showEstimates() {
  for (const [id, says] of Object.entries(STEP_SAYS)) {
    const p = priceText(estimateCache[id]);
    $(id).title = says + (p ? `\nRough guess: ${p}. The real cost depends on how long the answers are.` : '');
  }
}
function openSay(open) {
  const f = document.activeElement;
  const stranded = !open && !$('say-box').hidden && (!f || f === document.body || $('say-box').contains(f));
  $('say-box').hidden = !open;
  if (stranded) $('do-send').focus({ preventScroll: true });
  $('do-send').setAttribute('aria-expanded', String(open));
  $('do-send').classList.toggle('open', open);
}

/** Fill a synthesizer picker with the seated models; the remembered pick if seated. */
function fillPicker(sel, team) {
  sel.textContent = '';
  for (const id of team) {
    const o = el('option', null, `by ${E.SEAT[id].short}`);
    o.value = id;
    sel.appendChild(o);
  }
  sel.value = E.synthesizerFor(team, state.synthPick);
}
const fillSynthPicker = () => fillPicker($('synth-seat'), state.conv.team);
/** Directed synthesizes without stopping, so its synthesizer is chosen before it starts. */
const fillAskPicker = () => {
  fillPicker($('synth-ask'), state.team);
  $('synth-ask-wrap').hidden = state.mode !== 'directed';
};
/** One remembered choice, shown the same by both pickers: a pick made during a conversation
 *  is the one Directed uses next time. */
function rememberSynth(id) {
  state.synthPick = id;
  if (state.store) state.store.setSetting('synthesizer', id).catch(() => {});
  fillAskPicker();
  if (state.conv) { fillSynthPicker(); paintNext(); }
}

/** Any conversation can be kept (D12), even one whose every answer failed or was stopped:
 *  the question and what happened are still worth a copy. */
function setKeepable() {
  const any = !!state.conv && state.conv.steps.some(s => s.turns.length > 0);
  document.querySelectorAll('[data-download],[data-pdf]').forEach(b => { b.disabled = !any || state.busy; });
  $('run-foot').hidden = !any;
}

/* ------------------------------------------------------------ running ---- */
/** The callbacks for one step. They belong to the conversation the step runs in: if the
 *  page has moved on to another one, the record is still saved, but nothing is drawn. */
function hooks(conv = state.conv) {
  const here = () => state.conv === conv;
  return {
    key: state.key,
    signal: state.controller.signal,
    onStep: step => {
      persist(conv);
      if (!here()) return;
      drawStep(step);
      $('stage-now').textContent = (VERBS[step.kind] || step.name) + '…';
    },
    onTurn: (step, turn) => { if (here()) drawTurn(step, turn); },
    onDelta: (step, turn, chunk) => {
      if (!here()) return;
      const t = turnEls.get(turn.id);
      if (!t) return;
      t.body.textContent += chunk;
      if (step.kind !== 'synth') t.body.scrollIntoView({ block: 'nearest' });
    },
    // Saved after every completed answer: a closed tab loses at most what was in flight.
    onTurnDone: (step, turn) => {
      persist(conv);
      if (!here()) return;
      paintTurn(step, turn);
      paintLedger();
    },
  };
}

/** Run one step: the only way anything is sent. One step at a time. */
async function doStep(spec) {
  if (state.busy || !state.conv) return;
  if (!state.key) { openKey('Connect to OpenRouter first, then choose the step again.'); return; }
  state.busy = true;
  state.controller = new AbortController();
  $('stop').disabled = false;
  paintNext(); setKeepable();
  // The wording for this step: the user's edits for the next step, over their saved
  // defaults (C4). One action, one use: the edits go with this step and are cleared now.
  const edits = takePending(spec.kind === 'ask' ? 'ask' : state.conv.id);
  spec = Object.assign({}, spec, { instructions: Object.assign(nextDefaults(), edits) });
  let step;
  try {
    step = await E.runStep(state.conv, spec, hooks());
    afterStep(step);
  } finally {
    finishWork(step && step.stopped);
  }
  return step;
}

/** True if any model answered this step. If none did, the note stays in the box to send
 *  again; edits for the next step were used by this attempt (C4: that step alone). */
const answered = step => !!step && step.turns.some(t => t.ok);

/** Take the edits for the next step, leaving none pending. Edits are tied to where they
 *  were made: a conversation, or the ask page (for the next question). Edits made for one
 *  are never sent in the other. */
function takePending(where) {
  if ((state.pendingFor || 'ask') !== where) return {};
  const out = state.pending;
  state.pending = {};
  state.pendingFor = null;
  paintPending();
  return out;
}


/** A step from the next step bar. Text waiting in the box goes with it as a note (C9).
 *  The box is cleared once a model has answered; if none did, the note stays to resend. */
async function barStep(spec) {
  const note = $('say').value.trim();
  if (note && spec.kind !== 'room') spec = Object.assign({}, spec, { userNote: note });
  const step = await doStep(spec);
  if (note && E.received(step)) { $('say').value = ''; openSay(false); paintNext(); }
  else if (note && step) state.retained = { conv: state.conv.id, step: step.id, text: note };
  return step;
}

function finishWork(stopped) {
  state.busy = false;
  const conv = state.conv;
  const done = stopped ? 'stopped' : 'your move';
  $('stop').disabled = true;
  // "Your move" only once what was said is safely saved; until then it says so.
  if (conv && !conv.private && state.historyOk) {
    $('stage-now').textContent = 'saving…';
    persist(conv).then(() => {
      if (state.conv === conv && !state.busy) {
        $('stage-now').textContent = savesPending > 0 ? 'saving…' : conv.saveFailed ? 'not saved' : done;
      }
      renderHistory();
    });
  } else {
    $('stage-now').textContent = done;
  }
  paintLedger();
  paintNext();
  setKeepable();
  refreshKeyInfo();
}

/** The note shown under a cross review: the reveal the first time, then the rest. */
function reviewNote(instruction) {
  if (instruction === 'exchange') return NOTES.exchange;
  return state.conv.steps.some(s => s.kind === 'review' || s.kind === 'revise') ? NOTES.reconsider : NOTES.critique;
}

async function start() {
  const question = $('question').value.trim();
  if (!question) { $('question').focus(); return; }
  if (!state.key) { openKey('Connect to OpenRouter first, then press Ask the room again.'); return; }
  if (!state.team.length || state.busy) return;
  // The saved settings, Private above all, decide how this conversation is kept: wait for them.
  await state.historyReady;
  if (state.busy) return;
  if (!state.key) { openKey('Connect to OpenRouter first, then press Ask the room again.'); return; }
  state.nav++;

  const date = new Date().toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
  state.conv = E.newConversation({ question, team: state.team, date, mode: state.mode });
  state.conv.title = H.titleFor(question);
  // Started with Private on: kept in this tab only, until the user presses Save (D11).
  if (state.private || !state.historyOk) state.conv.private = true;
  closeHistory();
  paintPrivate();
  showView('run');
  $('run-question').textContent = question;
  $('run-question').focus();      // hiding the ask view drops focus to <body> otherwise
  $('ledger').hidden = true;
  $('say').value = '';
  state.retained = null;
  openSay(false);
  drawAll(state.conv);
  fillSynthPicker();

  if (state.mode === 'converse') {
    await doStep({ kind: 'ask', note: NOTES.ask });
    return;
  }
  // Directed: the four rounds and the synthesis, without stopping.
  state.busy = true;
  state.controller = new AbortController();
  $('stop').disabled = false;
  paintNext(); setKeepable();
  let outcome;
  let prev = null;
  try {
    const h = hooks();
    // A step's notice is written once it is finished, which is when the next one starts.
    h.onStep = step => {
      if (prev) afterStep(prev);
      prev = step;
      drawStep(step);
      $('stage-now').textContent = (VERBS[step.kind] || step.name) + '…';
    };
    // Saved defaults go with every round; an edit for the next step goes with the first
    // round that sends that wording (runDirected), and is cleared as the run starts.
    const edits = takePending('ask');
    outcome = await E.runDirected(state.conv, h, $('synth-ask').value, kind => {
      if (prev) { afterStep(prev); prev = null; }
      if (kind === 'short') {
        notice('<b>Fewer than two models are still answering.</b> There is no room left to ' +
               'argue with, so it went straight to the synthesis.');
      } else if (kind === 'failed') {
        notice('<b>The room stopped here</b> rather than synthesizing nothing.');
      }
    }, nextDefaults(), edits);

    if (prev) afterStep(prev);
  } finally {
    finishWork(outcome === 'stopped');
  }
}

/* ------------------------------------------------------------- replies ---- */
/** Open the reply box for a thread. A draft stays put until it is sent or cancelled:
 *  other steps, other replies and printing leave it alone. */
function openReply(seat, rootId) {
  const host = turnEls.get(rootId);
  if (!host) return;
  const open = host.thread.querySelector(':scope > .reply-form');
  if (open) { open.querySelector('textarea').focus(); return; }
  const f = el('div', 'reply-form');
  const id = 'reply-' + rootId;
  const label = el('label', 'sr-only', `Your reply to ${E.SEAT[seat].short}`);
  label.htmlFor = id;
  const ta = el('textarea');
  ta.id = id; ta.rows = 2;
  ta.placeholder = `A question or comment for ${E.SEAT[seat].short} alone…`;
  const send = el('button', 'btn-solid', `Send to ${E.SEAT[seat].short}`);
  send.type = 'button';
  const cancel = el('button', 'btn-quiet sm', 'Cancel');
  cancel.type = 'button';
  const row = el('div', 'reply-row');
  row.append(send, cancel);
  f.append(label, ta, row);
  host.thread.appendChild(f);
  ta.focus();
  send.disabled = state.busy;
  const go = () => {
    const text = ta.value.trim();
    if (!text) { ta.focus(); return; }
    if (state.busy) return;
    // The message moves into the thread; the box comes back only if nothing was sent.
    f.hidden = true;
    doStep({ kind: 'reply', seat, parent: rootId, text }).then(step => {
      // Kept until the model answers: a reply nobody received is not part of the thread.
      if (answered(step)) f.remove(); else f.hidden = false;
    });
  };
  send.addEventListener('click', go);
  cancel.addEventListener('click', () => f.remove());
  ta.addEventListener('keydown', e => { if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') go(); });
}

/* -------------------------------------------------------- instructions ----
 * What the models are told, in view but out of the way (C1–C9). A step's wording is
 * the user's edit for that step, else their saved default, else the built-in text.
 * The engine records what each step actually sent; finished steps show that record.
 */
const KEY_INFO = {
  critique: ['Cross review', 'the first time a model is shown the others'],
  reconsider: ['Cross review', 'every time after that'],
  exchange: ['Closing word', ''],
  revise: ['Revise', ''],
  'revise, first sight': ['Revise', 'when it is a model\'s first sight of the others'],
  'revise, nothing new': ['Revise', 'when a model has already read everything'],
  synthesis: ['Synthesize', ''],
  note: ['Your note', 'how a note you send with a step is introduced'],
  blind: ['Every step', 'standing instructions, before a model has seen the room'],
  room: ['Every step', 'standing instructions, once it has'],
  'restate, blind': ['Small print', 'the question, restated to a model that missed it, before it has seen the room'],
  restate: ['Small print', 'the same, once it has'],
  ask: ['Ask', 'around your opening question'],
  room_message: ['Follow-up to everyone', 'before a model has seen the room'],
  'room_message, room revealed': ['Follow-up to everyone', 'once a model has seen the room'],
  reply: ['Reply to one model', 'before it has seen the room'],
  'reply, room revealed': ['Reply to one model', 'once it has seen the room'],
};
const GROUPS = [
  ['The steps', ['ask', 'critique', 'reconsider', 'revise', 'revise, first sight', 'revise, nothing new', 'exchange', 'synthesis', 'note'], true],
  ['Standing instructions, for every step', ['blind', 'room'], false],
  ['Around your own messages', ['room_message', 'room_message, room revealed', 'reply', 'reply, room revealed',
    'restate, blind', 'restate'], false],
];

/* Wordings that go to a model before it has seen the room. The page never puts another
 * model's name or words into them; if the user writes one in, the page says so before it
 * is sent, because then the user is the one telling the model (C8). */
const BLIND_KEYS = ['blind', 'ask', 'room_message', 'reply', 'restate, blind'];
const ROOM_WORDS = new RegExp('\\b(' + E.SEATS.flatMap(s => [s.short, s.vendor]).concat(
  ['other (AI )?models?', 'several (AI )?models', 'the room', 'each other', 'the others']).join('|') + ')\\b', 'i');

/** The warning under a wording, or ''. */
function wordingWarning(key, text) {
  const out = [];
  const miss = E.missingPlaceholders(key, text);
  for (const h of miss) {
    const always = (E.ALWAYS_SENT[key] || []).includes(h);
    if (always && (h === 'question' || h === 'message' || h === 'note')) out.push(`Without {${h}}, your own words are added after this wording.`);
    else if (always) out.push(`Without {${h}}, it is added after this wording: a step always carries it.`);
    else out.push(`Without {${h}}, that part is not filled in.`);
  }
  if (BLIND_KEYS.includes(key)) {
    const m = text.match(ROOM_WORDS);
    if (m) out.push(`"${m[0]}": this goes to models that have not seen the room yet. Naming the others here tells them, and it will be sent as you wrote it.`);
  }
  return out.join(' ');
}

/** The saved defaults that differ from the built-in text. */
function nextDefaults() {
  const out = Object.assign({}, state.defaults);
  for (const k of Object.keys(out)) if (out[k] === E.BUILTIN[k]) delete out[k];
  return out;
}

/** Keep the saved defaults with the history's settings, so they travel with an export.
 *  Resolves to false if this browser will not keep them. */
async function saveDefaults() {
  if (!state.historyOk || !state.store) return false;
  try { await state.store.setSetting('instructions', state.defaults); return true; }
  catch (_) { return false; }
}

/** Change some saved defaults (a wording, or null for the built-in text) and leave the rest
 *  as stored: another tab may have saved its own since this one read them, and a change here
 *  must not undo it. The change applies in this tab at once; the promise says whether this
 *  browser kept it. One change at a time, so two quick ones cannot write over each other. */
let defaultsQueue = Promise.resolve();
function updateDefaults(changes) {
  const apply = obj => {
    for (const [k, v] of Object.entries(changes)) { if (v == null || v === E.BUILTIN[k]) delete obj[k]; else obj[k] = v; }
    return obj;
  };
  apply(state.defaults);
  const run = async () => {
    if (!state.historyOk || !state.store) return false;
    try {
      const stored = await state.store.getSetting('instructions', null);
      const merged = {};
      if (stored && typeof stored === 'object') {
        for (const [k, v] of Object.entries(stored)) if (KEY_INFO[k] && typeof v === 'string') merged[k] = v;
      }
      await state.store.setSetting('instructions', apply(merged));
      state.defaults = merged;
      return true;
    } catch (_) { return false; }
  };
  defaultsQueue = defaultsQueue.then(run, run);
  return defaultsQueue;
}

function paintPending() {
  const on = !!Object.keys(state.pending).length;
  const where = state.pendingFor || 'ask';
  $('pending').hidden = !on || !state.conv || where !== state.conv.id;
  $('pending-ask').hidden = !on || where !== 'ask';
}

/** Where an edit for the next step belongs: the conversation on screen, or the ask page. */
const editScope = () => (!$('run-view').hidden && state.conv ? state.conv.id : 'ask');
/** The edits waiting for the next step here. Edits made somewhere else are not shown here,
 *  and nothing done here changes them. */
const pendingHere = () => ((state.pendingFor || 'ask') === editScope() ? state.pending : {});

/** Each panel in the instructions dialog gets a number, so work that finishes after the
 *  panel was replaced (a slow save) leaves the new one alone. */
let panelSeq = 0;
const newPanel = () => ($('instr-body').dataset.panel = String(++panelSeq));
const stillShowing = token => $('instr-dialog').open && $('instr-body').dataset.panel === token;

const keyTitle = k => (KEY_INFO[k] ? KEY_INFO[k][0] + (KEY_INFO[k][1] ? ' — ' + KEY_INFO[k][1] : '') : k);

/** One wording, editable: its label and status, the text, what is filled in, any warning,
 *  and Reset. Reset is one click (C6): the original wording is back at once, for the next
 *  step and as the default. `problem` is where a failure to keep that is reported; `draft`
 *  is text typed elsewhere and not yet applied. `base` is the wording in force, which is
 *  what the text is compared with to tell whether it was changed. */
function instrItem(key, problem, draft) {
  const item = el('div', 'instr-item');
  const id = 'instr-' + key.replace(/[^a-z]+/g, '-');
  const label = el('label', 'instr-label');
  label.htmlFor = id;
  label.append(el('b', null, KEY_INFO[key][0]), document.createTextNode(KEY_INFO[key][1] ? ' — ' + KEY_INFO[key][1] : ''));
  const status = el('span', 'instr-status');
  const ta = el('textarea');
  ta.id = id;
  const rec = { item, ta, base: pendingHere()[key] ?? state.defaults[key] ?? E.BUILTIN[key] };
  ta.value = typeof draft === 'string' ? draft : rec.base;
  // Tall enough to read the whole wording without scrolling, within reason.
  const lines = ta.value.split('\n').reduce((n, l) => n + Math.max(1, Math.ceil(l.length / 88)), 0);
  ta.rows = Math.min(15, Math.max(4, lines));
  const holders = E.placeholdersOf(E.BUILTIN[key]);
  const hint = el('p', 'instr-hint', holders.length ? 'Filled in for you: ' + holders.map(h => `{${h}}`).join(', ') : '');
  hint.id = id + '-hint';
  const warn = el('p', 'instr-warn');
  warn.id = id + '-warn';
  warn.setAttribute('aria-live', 'polite');
  ta.setAttribute('aria-describedby', `${hint.id} ${warn.id}`);
  const reset = el('button', 'linkish', 'Reset to original');
  reset.type = 'button';
  reset.setAttribute('aria-label', `Reset ${keyTitle(key)} to the original wording`);
  rec.paint = () => {
    const v = ta.value;
    const p = pendingHere();
    status.textContent = v === E.BUILTIN[key] ? 'built-in'
      : key in p && v === p[key] ? 'edited for the next step'
      : key in state.defaults && v === state.defaults[key] ? 'your default' : 'changed, not yet applied';
    warn.textContent = wordingWarning(key, v);
    reset.hidden = v === E.BUILTIN[key] && !(key in state.defaults) && !(key in p);
  };
  reset.addEventListener('click', () => {
    delete pendingHere()[key];
    updateDefaults({ [key]: null }).then(ok => { problem.textContent = ok ? '' : 'This browser is not keeping your defaults.'; });
    paintPending();
    rec.base = E.BUILTIN[key];
    ta.value = E.BUILTIN[key];
    rec.paint();
    estimateKey = '';
    if (state.conv) paintNext();
  });
  ta.addEventListener('input', rec.paint);
  const top = el('div', 'instr-top');
  top.append(label, status);
  item.append(top, ta, hint, warn, reset);
  rec.paint();
  return rec;
}

/** Edit the wording before a step is sent (C4, C5, C6). `drafts` is text typed in a step's
 *  own panel and brought here unapplied. */
function openInstrEdit(drafts = {}) {
  const token = newPanel();
  const body = $('instr-body');
  body.textContent = '';
  const h = el('h3', null, 'Instructions');
  h.id = 'instr-title';
  body.append(h,
    el('p', 'dlg-note', 'What the models are told around your question and your messages. Your own ' +
      'words, and the other answers a step exists to show, are always sent. An edit goes with the next ' +
      'step you take (in Directed, the first round that uses that wording) unless you save it as your ' +
      'default. Words in braces, ' +
      'like {other answers}, are filled in for you.'));
  const problem = el('p', 'instr-warn');
  problem.setAttribute('role', 'alert');
  const recs = {};
  for (const [title, keys, open] of GROUPS) {
    const det = el('details', 'instr-group');
    // A group holding any wording other than the built-in text opens, and says how many,
    // so no edit or default is ever hidden in a closed group when the panel is saved.
    const P = pendingHere();
    const changed = keys.filter(k => k in P || k in state.defaults || k in drafts).length;
    det.open = open || changed > 0;
    det.appendChild(el('summary', null, title + (changed ? ` (${changed} changed)` : '')));
    if (title.startsWith('Standing')) {
      det.appendChild(el('p', 'instr-hint', 'The first of these goes to every model before it has seen ' +
        'the room. The page never puts another model\'s name or words into it; anything you write here, ' +
        'the models will read.'));
    }
    for (const key of keys) {
      recs[key] = instrItem(key, problem, drafts[key]);
      det.appendChild(recs[key].item);
    }
    body.appendChild(det);
  }
  body.appendChild(problem);
  const menu = el('menu');
  const btn = (text, cls, fn) => { const b = el('button', cls, text); b.type = 'button'; b.addEventListener('click', fn); return b; };
  const saveBtn = btn('Save as my default', 'btn-quiet', async () => {
    const P = pendingHere();
    // Only wordings touched in this panel, or waiting for the next step, become defaults:
    // a saved default the user did not touch here is never changed by saving another.
    const changes = {};
    for (const [k, r] of Object.entries(recs)) if (r.ta.value !== r.base || k in P) changes[k] = r.ta.value;
    const before = Object.assign({}, state.defaults);
    saveBtn.disabled = true;
    const ok = await updateDefaults(changes);
    saveBtn.disabled = false;
    // A default the browser would not keep must not look kept: say so, and leave the
    // edits as they were so nothing typed is lost.
    if (!ok) {
      state.defaults = before;
      if (stillShowing(token)) {
        problem.textContent = 'This browser would not save your defaults (a private window, or storage ' +
          'is full or blocked). Use for the next step still works.';
      }
      return;
    }
    for (const k of Object.keys(recs)) delete P[k];
    paintPending();
    estimateKey = '';
    if (state.conv) paintNext();
    if (stillShowing(token)) $('instr-dialog').close();
  });
  menu.append(
    btn('Reset all to original', 'btn-quiet', async () => {
      state.pending = {}; state.defaults = {};
      const ok = await saveDefaults();
      paintPending();
      openInstrEdit();
      if (!ok) $('instr-body').querySelector('[role=alert]').textContent = 'This browser is not keeping your defaults.';
    }),
    el('span', 'spacer'),
    btn('Cancel', 'btn-quiet', () => $('instr-dialog').close()),
    saveBtn,
    btn('Use for the next step', 'btn-solid', () => {
      // Edits made inside a conversation belong to it; edits made on the ask page go with
      // the next question, and only with it. Edits waiting somewhere else are replaced.
      if ((state.pendingFor || 'ask') !== editScope()) state.pending = {};
      for (const [k, r] of Object.entries(recs)) {
        const base = state.defaults[k] ?? E.BUILTIN[k];
        if (r.ta.value === base) delete state.pending[k]; else state.pending[k] = r.ta.value;
      }
      state.pendingFor = editScope();
      estimateKey = '';
      paintNext();
      paintPending();
      $('instr-dialog').close();
    }));
  body.appendChild(menu);
  if (!$('instr-dialog').open) $('instr-dialog').showModal();
}

/* The pencil beside a step on the bar: what that step tells the models, and a way to change
 * it. Only that step's wordings; everything else is under All instructions. */
const STEP_KEYS = {
  review: ['critique', 'reconsider'],
  revise: ['revise', 'revise, first sight', 'revise, nothing new'],
  synth: ['synthesis'],
};
const STEP_TITLE = { review: 'Cross review', revise: 'Revise', synth: 'Synthesize' };
const STEP_GETS = {
  review: 'Each model gets this with the answers it has not read yet.',
  revise: 'Each model gets this with what the others have said since it last looked.',
  synth: 'The model that writes the synthesis gets this, with the whole conversation.',
};

/** The wordings this step would use if taken now, else the one it uses most. */
function wordingsNow(kind) {
  const keys = STEP_KEYS[kind];
  let now = [];
  if (state.conv) {
    const spec = kind === 'synth' ? { kind, seat: $('synth-seat').value || state.conv.team[0] } : { kind };
    try { now = E.promptsFor(state.conv, spec).filter(k => keys.includes(k)); } catch (_) { now = []; }
  }
  if (now.length) return keys.filter(k => now.includes(k));
  const met = !!state.conv && state.conv.steps.some(s => s.kind === 'review' || s.kind === 'revise');
  return [kind === 'review' ? (met ? 'reconsider' : 'critique') : kind === 'revise' ? (met ? 'revise' : 'revise, first sight') : 'synthesis'];
}

function openStepInstr(kind) {
  // Which wording comes next depends on what each model has read, which changes while a
  // step runs: the pencils wait, like the buttons.
  if (state.busy) return;
  const token = newPanel();
  const title = STEP_TITLE[kind];
  const main = wordingsNow(kind);
  const rest = STEP_KEYS[kind].filter(k => !main.includes(k));
  const body = $('instr-body');
  body.textContent = '';
  const h = el('h3', null, `${title}: what the models are told`);
  h.id = 'instr-title';
  body.append(h, el('p', 'dlg-note', `${STEP_GETS[kind]} Words in braces, like ` +
    `${kind === 'synth' ? '{conversation}' : '{other answers}'}, are filled in for you. What you save here is used ` +
    `for every ${title} from now on, in this conversation and the next.`));
  const problem = el('p', 'instr-warn');
  problem.setAttribute('role', 'alert');
  const recs = {};
  for (const key of main) { recs[key] = instrItem(key, problem); body.appendChild(recs[key].item); }
  if (rest.length) {
    const det = el('details', 'instr-group');
    const P = pendingHere();
    const changed = rest.filter(k => k in P || k in state.defaults).length;
    det.open = changed > 0;
    det.appendChild(el('summary', null, `${rest.length === 1 ? 'Another version' : 'Other versions'}, for other moments` +
      (changed ? ` (${changed} changed)` : '')));
    for (const key of rest) { recs[key] = instrItem(key, problem); det.appendChild(recs[key].item); }
    body.appendChild(det);
  }
  body.appendChild(problem);
  const menu = el('menu');
  const btn = (text, cls, fn) => { const b = el('button', cls, text); b.type = 'button'; b.addEventListener('click', fn); return b; };
  const cancel = btn('Cancel', 'btn-quiet', () => $('instr-dialog').close());
  const saveBtn = btn('Save', 'btn-solid', async () => {
    const P = pendingHere();
    const changes = {};
    for (const [k, r] of Object.entries(recs)) if (r.ta.value !== r.base || k in P) changes[k] = r.ta.value;
    if (!Object.keys(changes).length) { $('instr-dialog').close(); return; }
    for (const k of Object.keys(changes)) delete P[k];
    paintPending();
    saveBtn.disabled = true;
    // Used from now on either way; if this browser will not keep it, it lasts until the tab closes.
    const ok = await updateDefaults(changes);
    for (const [k, v] of Object.entries(changes)) recs[k].base = v;
    estimateKey = '';
    if (state.conv) paintNext();
    if (!stillShowing(token)) return;
    saveBtn.disabled = false;
    for (const r of Object.values(recs)) r.paint();
    if (!ok) {
      problem.textContent = 'Saved for now. This browser is not keeping settings (a private window, or storage ' +
        'is full or blocked), so it lasts until you close this tab.';
      cancel.textContent = 'Close';
      return;
    }
    // Anything typed while it was saving stays on screen, marked as not yet applied.
    if (Object.values(recs).some(r => r.ta.value !== r.base)) return;
    $('instr-dialog').close();
  });
  menu.append(
    // What was typed here and not yet saved goes along, unapplied.
    btn('All instructions…', 'btn-quiet', () => {
      const drafts = {};
      for (const [k, r] of Object.entries(recs)) if (r.ta.value !== r.base) drafts[k] = r.ta.value;
      openInstrEdit(drafts);
    }),
    el('span', 'spacer'),
    cancel,
    saveBtn);
  body.appendChild(menu);
  $('instr-dialog').showModal();
  // Start at the top of the wording, not at its end.
  const first = body.querySelector('textarea');
  if (first) { first.focus({ preventScroll: true }); first.setSelectionRange(0, 0); first.scrollTop = 0; }
}

/** A long block of text in its own scroll area, reachable from the keyboard. */
function scrollPre(text, label) {
  const pre = el('pre', 'instr-pre', text);
  pre.tabIndex = 0;
  pre.setAttribute('role', 'region');
  pre.setAttribute('aria-label', label);
  return pre;
}

/** A finished step, read-only (C2, C3): the wording it sent, and the exact messages any one
 *  model received, other answers and all. */
function openInstrView(stepId, turnId) {
  const k = state.conv.steps.findIndex(s => s.id === stepId);
  const step = state.conv.steps[k];
  if (!step) return;
  newPanel();
  const body = $('instr-body');
  body.textContent = '';
  const edited = E.editedKeys(step);
  const h = el('h3', null, step.kind === 'reply' ? `What ${E.SEAT[step.seat].short} was sent` : `What was sent — ${step.name}`);
  h.id = 'instr-title';
  body.append(h);
  const noAnswer = step.turns.length && !step.turns.some(t => t.ok || t.pending || (t.text || '').trim());
  body.appendChild(el('p', 'dlg-note', noAnswer
    ? `No answer came back for this step, so it may not have reached OpenRouter. This is what was ` +
      `prepared for it${edited.length ? ', with edited instructions (marked)' : ''}. It is not part of the conversation the models see.`
    : edited.length ? 'This step was sent with edited instructions. The edited wording is marked.'
    : 'This step was sent with the built-in instructions.'));
  const det = el('details', 'instr-group');
  det.appendChild(el('summary', null, 'The wording it used'));
  const keys = Object.keys(step.sent || {});
  if (!keys.length) det.appendChild(el('p', 'instr-hint', 'This step sent only your own words.'));
  for (const key of keys) {
    const item = el('div', 'instr-item');
    const top = el('div', 'instr-top');
    top.append(el('span', 'instr-label', keyTitle(key)), el('span', 'instr-status', edited.includes(key) ? 'edited' : 'built-in'));
    item.append(top, scrollPre(step.sent[key], keyTitle(key)));
    det.appendChild(item);
  }
  body.appendChild(det);

  // Answers still arriving were sent the same as the finished ones; show them all.
  const turns = step.turns;
  if (turns.length) {
    const pick = el('div', 'instr-pick');
    const label = el('label', null, 'Exactly what was prepared and sent to ');
    const sel = el('select');
    sel.id = 'instr-seat';
    label.htmlFor = sel.id;
    for (const t of turns) { const o = el('option', null, E.SEAT[t.seat].label); o.value = t.id; sel.appendChild(o); }
    if (turnId) sel.value = turnId;
    pick.append(label, sel);
    const msgs = el('div', 'instr-msgs');
    const show = () => {
      msgs.textContent = '';
      const t = turns.find(x => x.id === sel.value);
      const names = { system: 'Standing instructions', user: 'Sent to the model', assistant: 'Its own earlier answer' };
      const noEvidence = !t.pending && !t.ok && !(t.text || '').trim() && !(t.meta && t.meta.http === 200);
      if (noEvidence) msgs.appendChild(el('p', 'instr-hint', `No answer came back from ${E.SEAT[t.seat].short}, ` +
        'so this may not have reached OpenRouter. It is what the page prepared to send.'));
      for (const m of E.sentTo(state.conv, k, t)) {
        const box = el('div', `instr-msg role-${m.role}`);
        box.append(el('span', 'instr-role', names[m.role] || m.role), scrollPre(m.content, names[m.role] || m.role));
        msgs.appendChild(box);
      }
    };
    sel.addEventListener('change', show);
    show();
    body.append(pick, msgs);
  }
  const menu = el('menu');
  const close = el('button', 'btn-solid', 'Close');
  close.type = 'button';
  close.addEventListener('click', () => $('instr-dialog').close());
  menu.append(el('span', 'spacer'), close);
  body.appendChild(menu);
  $('instr-dialog').showModal();
}

/* ----------------------------------------------------- connect with OpenRouter ----
 * The sign-in flow OpenRouter documents for pages with no server (OAuth with PKCE). The
 * user signs in at openrouter.ai, which sends them back here with a one-time code; this
 * page swaps the code for a key, at openrouter.ai. Nothing else is involved.
 */
const PKCE = 'clock.pkce';
const b64url = bytes => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

async function connectOpenRouter() {
  // A missing or impossible limit would open sign-in with no cap at all: ask for a real one.
  const limit = Number($('connect-limit').value);
  if (!Number.isFinite(limit) || limit < 1 || limit >= 1000000) {
    $('key-state').textContent = 'Set a spending limit of at least $1 first. You can change it again at OpenRouter.';
    $('connect-limit').focus();
    return;
  }
  // Signing in leaves this page. Work that exists only in this tab would be lost.
  const c = state.conv;
  if (c && (c.private || c.unsaved || !state.historyOk || state.busy) &&
      !confirm('Signing in leaves this page, and the conversation on it is not saved in this browser. ' +
        'Leave anyway? (Export keeps a copy.)')) return;
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
  const check = b64url(crypto.getRandomValues(new Uint8Array(16)));
  try {
    // The verifier waits in this tab until the user comes back, never in the address; the
    // question being written waits with it, so it is there on return.
    // So is the conversation open now, if it is saved here, to reopen on the way back.
    const back = c && !c.private && !c.unsaved && state.historyOk && !$('run-view').hidden ? c.id : null;
    sessionStorage.setItem(PKCE, JSON.stringify({ verifier, state: check, remember: $('remember').checked,
      at: Date.now(), draft: $('question').value, conv: back }));
  } catch (_) {
    $('key-state').textContent = 'This browser is blocking the storage sign-in needs for this tab. Paste a key instead.';
    return;
  }
  location.assign(authUrl(challenge, check, limit));
}

/** The sign-in address, with the parameters OpenRouter documents for it. */
function authUrl(challenge, check, limit) {
  const url = new URL('https://openrouter.ai/auth');
  url.searchParams.set('callback_url', location.origin + '/v2/');
  url.searchParams.set('code_challenge', challenge);
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('state', check);
  url.searchParams.set('key_label', 'Room of Models');
  if (Number.isFinite(limit) && limit > 0 && limit < 1000000) url.searchParams.set('limit', String(Math.round(limit * 100) / 100));
  return url.toString();
}

/** Back from openrouter.ai with ?code=...: swap it for a key, then take it out of the address. */
async function finishConnect() {
  const q = new URLSearchParams(location.search);
  const code = q.get('code');
  if (!code) return;
  // The code leaves the address first, whatever else happens.
  history.replaceState(null, '', location.pathname + location.hash);
  let saved = null;
  try { saved = JSON.parse(sessionStorage.getItem(PKCE) || 'null'); sessionStorage.removeItem(PKCE); } catch (_) {}
  if (saved && typeof saved.draft === 'string' && saved.draft && !$('question').value) $('question').value = saved.draft;
  if (!saved || q.get('state') !== saved.state || Date.now() - saved.at > 10 * 60 * 1000) {
    openKey('That sign-in could not be finished here (it was started in another tab, or took longer ' +
      'than ten minutes). Press Connect to OpenRouter again.', 'signin');
    return;
  }
  try {
    const res = await fetch('https://openrouter.ai/api/v1/auth/keys', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, code_verifier: saved.verifier, code_challenge_method: 'S256' }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || typeof body.key !== 'string' || !keyOk(body.key)) throw new Error(`HTTP ${res.status}`);
    state.key = body.key;
    state.remembered = !!saved.remember;
    let kept = true;
    try {
      if (state.remembered) localStorage.setItem(LS_KEY, state.key); else localStorage.removeItem(LS_KEY);
    } catch (_) { kept = false; state.remembered = false; }
    paintKey();
    if (typeof saved.conv === 'string' && saved.conv) {
      await state.historyReady;
      await openConversation(saved.conv);
    }
    await refreshKeyInfo();
    openKey(!kept ? 'Connected, for this tab only: this browser would not keep the key.'
      : state.remembered ? 'Connected. The key is kept in this browser.' : 'Connected, for this tab only.');
  } catch (e) {
    openKey(`OpenRouter did not hand over a key (${e.message}). Press Connect to OpenRouter to try again.`, 'signin');
  }
}

/* -------------------------------------------------------------- history ----
 * Every conversation is saved in this browser as it happens (D1), after each completed
 * answer, unless it was started in private mode (D11). Nothing is ever uploaded: the
 * page's policy lets it reach openrouter.ai and nothing else (D8).
 */
const H = History;

/** Open the history database, and move settings that release 2 kept elsewhere into it. */
async function initHistory() {
  let backend = H.idbBackend();
  try {
    await backend.all('settings');
    state.historyOk = true;
  } catch (_) {
    // A private window, or storage switched off: keep this tab's conversations in memory,
    // and say plainly that nothing outlives the tab.
    backend = H.memoryBackend();
    state.historyOk = false;
  }
  state.store = H.makeStore(backend);
  try {
    const ins = await state.store.getSetting('instructions', null);
    if (ins && typeof ins === 'object') {
      state.defaults = {};
      for (const [k, v] of Object.entries(ins)) if (KEY_INFO[k] && typeof v === 'string') state.defaults[k] = v;
    } else if (Object.keys(state.defaults).length && state.historyOk) {
      await state.store.setSetting('instructions', state.defaults);
      try { localStorage.removeItem(LS_INSTR); } catch (_) {}
    }
    const s = await state.store.getSetting('synthesizer', null);
    if (E.SEAT[s]) state.synthPick = s;
    else if (state.synthPick && state.historyOk) {
      await state.store.setSetting('synthesizer', state.synthPick);
      try { localStorage.removeItem(LS_SYNTH); } catch (_) {}
    }
  } catch (_) { /* the other settings stay as loaded */ }
  try {
    state.private = (await state.store.getSetting('private', false)) === true;
  } catch (_) {
    state.private = true;          // if the switch cannot be read, assume it was on
  }
  fillAskPicker();
  $('private').indeterminate = false;
  $('private').checked = state.private || !state.historyOk;   // a browser that keeps nothing is private
  $('private').disabled = !state.historyOk;      // enabled only now that the setting is known
  $('hist-where').textContent = state.historyOk
    ? 'Saved in this browser only; nothing goes to Tandem Works. Continuing one sends it to OpenRouter, like ' +
      'every step. Private keeps a conversation out of history.'
    : 'This browser is not keeping history (a private window, or storage is switched off). ' +
      'Export keeps a copy.';
  await renderHistory();
}

/** Save the open conversation as it is now. Writes are queued so they land in order. */
let saving = Promise.resolve();
let savesPending = 0;
function persist(conv) {
  if (!conv || conv.private || conv.unsaved || !state.historyOk || !state.store) return saving;
  const firstSave = !conv.rev;
  savesPending++;
  saving = saving.then(() => (conv.unsaved ? null : state.store.write(conv))).then(() => {
    if (firstSave) renderHistory();
    askPersistence();
  }).then(() => { delete conv.saveFailed; }, e => {
    // A copy that another tab has continued or deleted is never written over (that would
    // undo the other tab): saving this copy stops, and the page says why. Any other failure
    // is tried again at the next save, and reported once.
    if (e.conflict) {
      if (conv.unsaved) return;
      conv.unsaved = e.conflict;
      const why = e.conflict === 'deleted' ? 'It was deleted from the history in another tab.'
        : 'It was continued in another tab; reopen it from the history to see that.';
      if (state.conv === conv) notice(`<b>This conversation is no longer being saved.</b> ${E.esc(why)} Export keeps a copy of what is on this page.`);
      return;
    }
    conv.saveFailed = true;
    if (!conv.saveWarned && state.conv === conv) {
      conv.saveWarned = true;
      notice('<b>This browser would not store the latest part of this conversation</b> (storage may be full). ' +
        'It will try again at the next answer; Export keeps a copy.');
    }
  }).finally(() => { savesPending--; });
  return saving;
}

/** Ask once a page for storage the browser will not clear on its own, after something is
 *  first saved or imported. Chrome and Safari decide without asking; Firefox asks the user. */
function askPersistence() {
  if (askPersistence.asked || !navigator.storage || !navigator.storage.persist) return;
  askPersistence.asked = true;
  navigator.storage.persisted().then(p => p || navigator.storage.persist()).catch(() => {});
}

async function renderHistory() {
  const ul = $('hist-list');
  const items = state.store ? await state.store.list() : [];
  ul.textContent = '';
  if (!items.length) {
    ul.appendChild(el('li', 'hist-empty', state.historyOk ? 'Your conversations will be listed here.' : ''));
  }
  for (const it of items) {
    const li = el('li', 'hist-item');
    const open = el('button', 'hist-open');
    open.type = 'button';
    open.append(el('span', 'hist-title', it.title || 'Untitled'),
      el('span', 'hist-when', new Date(it.updated).toLocaleDateString(undefined, { day: 'numeric', month: 'short' }) +
        (it.mode === 'directed' ? ' · Directed' : '')));
    if (state.conv && state.conv.id === it.id) open.setAttribute('aria-current', 'true');
    open.addEventListener('click', () => openConversation(it.id));
    const acts = el('span', 'hist-acts');
    const rename = el('button', 'linkish', 'Rename');
    rename.type = 'button';
    rename.setAttribute('aria-label', `Rename “${it.title}”`);
    rename.addEventListener('click', () => renameItem(li, it));
    const del = el('button', 'linkish', 'Delete');
    del.type = 'button';
    del.setAttribute('aria-label', `Delete “${it.title}”`);
    del.addEventListener('click', () => deleteConversation(it));
    acts.append(rename, del);
    li.append(open, acts);
    ul.appendChild(li);
  }
  $('hist-export').disabled = !items.length;
  $('hist-clear').disabled = !items.length;
}

function renameItem(li, it) {
  const input = el('input', 'hist-rename');
  input.type = 'text';
  input.value = it.title || '';
  input.maxLength = 120;
  input.setAttribute('aria-label', 'New name');
  li.textContent = '';
  li.appendChild(input);
  input.focus(); input.select();
  let done = false;
  const finish = async keep => {
    if (done) return;
    done = true;
    const title = input.value.replace(/\s+/g, ' ').trim();
    if (keep && title && title !== it.title) {
      const conv = state.conv && state.conv.id === it.id ? state.conv : await state.store.read(it.id);
      if (conv) { conv.title = title.slice(0, 120); await persist(conv); }
    }
    renderHistory();
  };
  input.addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); finish(true); }
    // Escape here cancels the rename only, not the whole drawer.
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finish(false); }
  });
  input.addEventListener('blur', () => finish(true));
}

async function deleteConversation(it) {
  if (state.busy && state.conv && state.conv.id === it.id) return;
  if (!confirm(`Delete “${it.title}”? It is removed from this browser and cannot be brought back.`)) return;
  await saving;
  const gone = await state.store.read(it.id);
  try { await state.store.remove(it.id); }
  catch (_) { $('hist-msg').textContent = 'That conversation could not be deleted.'; renderHistory(); return; }
  if (gone) clearQuestionOf(gone.question);
  if (state.conv && state.conv.id === it.id && !state.busy) forgetOpen();
  renderHistory();
}

/** Leaving a private conversation, or deleting one, takes its question out of the ask box. */
function clearQuestionOf(question) {
  if (question && $('question').value.trim() === question.trim()) $('question').value = '';
}

/** The open conversation is gone: take it off the screen, question included, so the next
 *  person at this browser does not find it on the ask page. */
function forgetOpen() {
  const q = state.conv && state.conv.question;
  state.conv = null;
  state.nav++;
  stepEls.clear(); turnEls.clear();
  $('steps').textContent = '';
  $('run-question').textContent = '';
  if (q && $('question').value.trim() === q) $('question').value = '';
  showView('ask');
}

async function deleteAll() {
  if (state.busy) return;
  if (!confirm('Delete every saved conversation from this browser? This cannot be undone. ' +
    'Export first if you want a copy.')) return;
  const open = state.conv;
  const questions = [];
  for (const it of await state.store.list()) { const c = await state.store.read(it.id); if (c) questions.push(c.question); }
  await saving;
  try { await state.store.removeAll(); }
  catch (_) { $('hist-msg').textContent = 'Not everything could be deleted. What is still here is listed.'; }
  questions.forEach(clearQuestionOf);
  if (open && state.conv === open && !open.private && !state.busy && !(await state.store.read(open.id))) forgetOpen();
  renderHistory();
}

/** Reopen a saved conversation exactly as it ran (D3), ready to continue (D4). */
async function openConversation(id) {
  if (state.busy) return;
  const ticket = ++state.nav;
  await saving;
  const raw = await state.store.read(id);
  // Something else happened while this was being read (a question was asked, another
  // conversation opened): that wins, and this read is dropped.
  if (ticket !== state.nav || state.busy) return;
  // Even our own database goes through the same checks as an imported file: it also
  // turns an answer that was still arriving when the page closed into an interruption.
  const info = {};
  const conv = raw && H.sanitizeConversation(raw, E, info);
  if (!conv) { alert('This conversation could not be opened.'); return; }
  state.conv = conv;
  // Edits waiting for another conversation do not follow into this one; edits made on the
  // ask page keep waiting for the next question.
  if (state.pendingFor && state.pendingFor !== 'ask') { state.pending = {}; state.pendingFor = null; }
  paintPending();
  closeHistory();
  showView('run');
  $('run-question').textContent = conv.question;
  $('say').value = '';
  state.retained = null;
  openSay(false);
  drawAll(conv);
  modelChanges(conv);
  fillSynthPicker();
  if (conv.steps.length) paintLedger(); else $('ledger').hidden = true;
  $('stage-now').textContent = 'reopened';
  paintNext();
  setKeepable();
  paintPrivate();
  // Opening never writes: another tab may still be answering this conversation, and an
  // interruption is worked out again on every open anyway.
  $('run-question').focus();
  renderHistory();
}

/** D5: if a seat's model has changed since this conversation, say so before it continues. */
function modelChanges(conv) {
  const lines = [];
  for (const id of conv.team) {
    const used = [...new Set(conv.steps.flatMap(s => s.turns.filter(t => t.seat === id).map(t => t.model)))];
    const now = E.SEAT[id].model;
    const old = used.filter(m => m !== now);
    if (old.length) {
      lines.push(`${E.esc(E.SEAT[id].short)}'s seat was ${old.map(m => `<code>${E.esc(m)}</code>`).join(' and ')} ` +
        `and is now <code>${E.esc(now)}</code>`);
    }
  }
  if (!lines.length) return;
  const d = el('div', 'notice');
  d.innerHTML = `<b>Since this conversation began, the room has changed.</b> ${lines.join('; ')}. ` +
    'Earlier answers keep the name of the model that wrote them; anything you ask now is answered by ' +
    'the current model, which is given the earlier answers as its own.';
  $('steps').prepend(d);
}

/** The private mark on a conversation, and its Save button (D11). */
function paintPrivate() {
  const c = state.conv;
  const on = !!(c && c.private);
  $('private-badge').hidden = !on;
  $('save-private').hidden = !on || !state.historyOk;
}

function setPrivate(on) {
  state.private = on;
  if (state.store) state.store.setSetting('private', on).catch(() => {});
}

function cssText() {
  let css = '';
  for (const sheet of document.styleSheets) {
    try { for (const rule of sheet.cssRules) css += rule.cssText + '\n'; }
    catch (_) { /* a stylesheet we cannot read is one we did not ship */ }
  }
  return css;
}

/** One conversation as a zip: the transcript as a script-free page, as text, and the
 *  data file that Import reads (D7). */
function exportOne() {
  const zip = H.exportZip([state.conv], E, cssText());
  saveFile(zip, 'application/zip', `room-of-models-${H.slugOf(state.conv.question)}.zip`);
}

/** The whole history, with the saved settings. The OpenRouter key is never in it. */
async function exportAll() {
  await saving;
  const convs = [];
  for (const it of await state.store.list()) {
    const c = await state.store.read(it.id);
    if (c) convs.push(c);
  }
  const zip = H.exportZip(convs, E, cssText(), { instructions: state.defaults, synthesizer: state.synthPick });
  saveFile(zip, 'application/zip', `room-of-models-history-${new Date().toISOString().slice(0, 10)}.zip`);
}

async function importFile(file) {
  const say = msg => { $('hist-msg').textContent = msg; };
  if (!file) return;
  if (file.size > 1024 * 1024 * 1024) { say('That file is too large to import here.'); return; }
  let got;
  try {
    got = await H.importZip(new Uint8Array(await file.arrayBuffer()), E);
  } catch (e) {
    say(e.message || 'That file could not be read.');
    return;
  }
  let added = 0, kept = 0, failed = 0;
  try {
    for (const conv of got.conversations) {
      // The newer copy wins, with its own revision and dates; an older or equal copy of one
      // already here is left alone.
      try { if (await state.store.restore(conv)) added++; else kept++; }
      catch (_) { failed++; }
    }
  } finally {
    const bits = [`Imported ${added} conversation${added === 1 ? '' : 's'}.`];
    if (kept) bits.push(`${kept} ${kept === 1 ? 'was' : 'were'} already here.`);
    if (got.refused) bits.push(`${got.refused} could not be read and ${got.refused === 1 ? 'was' : 'were'} skipped.`);
    if (failed) bits.push(`${failed} could not be stored (storage may be full).`);
    if (added) askPersistence();
    say(bits.join(' '));
    renderHistory();
  }
  if (got.settings && got.settings.synthesizer && !state.synthPick) rememberSynth(got.settings.synthesizer);
  // Saved instructions in the file are someone's wording for every future question: offered,
  // shown, and used only if the user says so.
  const ins = got.settings && got.settings.instructions;
  if (ins && Object.keys(ins).length) {
    const b = el('button', 'linkish', 'Use them as my defaults');
    b.type = 'button';
    b.addEventListener('click', async () => {
      const list = Object.keys(ins).map(k => keyTitle(k)).join('\n• ');
      if (!confirm(`Replace your saved instructions with the file's wording for:\n• ${list}\n\nYou can see and reset ` +
        'them in Instructions.')) return;
      const before = state.defaults;
      state.defaults = Object.assign({}, ins);
      if (await saveDefaults()) { say('The file\'s instructions are now your defaults.'); return; }
      state.defaults = before;
      say('This browser would not save them, so they are not in use.');
    });
    const m = $('hist-msg');
    m.append(document.createTextNode(' The file also has saved instructions. '), b);
  }
}

const DRAWER_BEHIND = ['.bar', '#ask-view', '#run-view', '#how-view'];
function openHistory() {
  document.body.classList.add('history-open');
  $('open-history').setAttribute('aria-expanded', 'true');
  // While the drawer covers the page, the page behind it cannot take focus.
  DRAWER_BEHIND.forEach(q => document.querySelector(q).setAttribute('inert', ''));
  $('hist-close').focus();
}
function closeHistory() {
  if (!document.body.classList.contains('history-open')) return;
  document.body.classList.remove('history-open');
  DRAWER_BEHIND.forEach(q => document.querySelector(q).removeAttribute('inert'));
  $('open-history').setAttribute('aria-expanded', 'false');
  if (document.activeElement === document.body || $('history').contains(document.activeElement)) $('open-history').focus();
}

/* ---------------------------------------------------------- diagnostics --- */
/**
 * A report for a failing seat, built here in the page. It carries no API key and
 * no model output — only what the conversation asked for and what came back wrong.
 */
function diagnostics() {
  const c = state.conv;
  const turn = (st, t) => ({
    step: st.name,
    kind: st.kind,
    seat: t.seat,
    model: t.model,
    ok: t.ok,
    http: t.meta ? t.meta.http ?? null : null,
    finish_reason: t.meta ? t.meta.finish ?? null : null,
    provider: t.meta ? t.meta.provider ?? null : null,
    model_served: t.meta ? t.meta.served ?? null : null,
    latency_s: t.meta ? t.meta.latency ?? null : null,
    answer_chars: (t.text || '').length,
    chars_before_error: t.meta ? t.meta.errorAfterChars ?? null : null,
    usage: (t.meta && t.meta.usage) || null,
    error: (t.meta && t.meta.error) || null,
    error_detail: (t.meta && t.meta.errorDetail) || null,
    error_body: (t.meta && t.meta.errorBody) || null,
  });
  return {
    what: 'Room of Models diagnostics (version 2). No API key and no model text are included.',
    when: new Date().toISOString(),
    page: location.origin + location.pathname,
    user_agent: navigator.userAgent,
    conversation: {
      mode: c.mode,
      team: c.team,
      question_chars: c.question.length,
      steps: c.steps.map(s => s.kind),
    },
    seats: E.SEATS.filter(s => c.team.includes(s.id)).map(s => ({ id: s.id, model: s.model })),
    turns: c.steps.flatMap(st => st.turns.map(t => turn(st, t))),
  };
}

async function copyDiagnostics(btn) {
  const text = JSON.stringify(diagnostics(), null, 2);
  const say = m => { btn.textContent = m; setTimeout(() => { btn.textContent = 'Copy diagnostics'; }, 2400); };
  try {
    await navigator.clipboard.writeText(text);
    say('Copied — paste it into the bug report');
  } catch (_) {
    saveFile(text, 'application/json', 'room-of-models-diagnostics.json');
    say('Saved as a file');
  }
}

/* --------------------------------------------------- keeping a copy ---- */
function saveFile(text, type, name) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement('a');
  a.href = url; a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}


/** Save as PDF is the browser's own print dialog; the print stylesheet in v2.css
 *  leaves the conversation and drops every control. No PDF library. */
function savePdf() {
  window.print();
}

/* ---------------------------------------------------- what is left on the key ----
 * Any key can ask OpenRouter for its own limit and spending (GET /api/v1/key). The account's
 * balance needs a management key, so it is not shown. Asked for when the page opens, after
 * connecting, and after every step; a failure to ask shows nothing rather than a guess. */
let keyInfoAsk = 0;
async function refreshKeyInfo() {
  const key = state.key;
  const ask = ++keyInfoAsk;                   // only the latest ask may paint
  let info = null;
  if (key) {
    try {
      const res = await fetch('https://openrouter.ai/api/v1/key', { headers: { Authorization: `Bearer ${key}` } });
      const body = res.ok ? await res.json() : null;
      info = readKeyInfo(body, key);
    } catch (_) { /* nothing shown is better than a wrong figure */ }
  }
  if (ask !== keyInfoAsk) return;
  state.keyInfo = info;
  paintKeyInfo();
}
/** What OpenRouter said about a key, or null unless it said it plainly: a limit of null means
 *  no limit; a number needs what is left (or, for a limit that never resets, what was used). */
function readKeyInfo(body, key) {
  const d = body && typeof body === 'object' && body.data && typeof body.data === 'object' ? body.data : null;
  if (!d || !('limit' in d)) return null;
  const n = v => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const reset = ['daily', 'weekly', 'monthly'].includes(d.limit_reset) ? d.limit_reset : null;
  if (d.limit === null) return { key, limit: null };
  const limit = n(d.limit), remaining = n(d.limit_remaining), usage = n(d.usage);
  if (limit == null) return null;
  const left = remaining != null ? remaining : !reset && usage != null ? limit - usage : null;
  return left == null ? null : { key, limit, left: Math.max(0, left), reset };
}
/** The figures, only for the key in use now. */
const keyInfo = () => (state.keyInfo && state.key && state.keyInfo.key === state.key ? state.keyInfo : null);
/** Dollars left on the key, or null when it has no limit or nothing is known. */
function keyLeft() {
  const i = keyInfo();
  return i && i.limit != null ? i.left : null;
}
const dollars = v => (v > 0 && v < 0.01 ? 'less than $0.01' : `$${v.toFixed(2)}`);
function keyLeftText() {
  const i = keyInfo();
  if (!i) return '';
  if (i.limit == null) return 'This key has no spending limit.';
  return `${dollars(i.left)} of $${i.limit.toFixed(2)} left on this key${i.reset ? ` (the limit resets ${i.reset})` : ''}.`;
}
function paintKeyInfo() {
  estimateKey = '';
  if (state.conv) {
    if (state.conv.steps.length) paintLedger();
    if (!$('run-view').hidden) paintNext();
  }
  paintKeyLeftLine();
  $('open-key').title = keyLeftText();
  $('key-left-note').textContent = keyLeftText();
  $('key-left-note').hidden = !keyLeftText();
}
/** Above the next steps, only when the key is used up. Otherwise what is left shows quietly
 *  in the cost line and the connect dialog. Cost guesses never raise a warning: they can be
 *  far off, since how long the answers run decides the real cost. */
function paintKeyLeftLine() {
  const box = $('key-left');
  const left = keyLeft();
  box.hidden = left !== 0;
  if (box.hidden) return;
  const p = el('p');
  p.append(el('b', null, 'Nothing is left on this key.'),
    ` Its $${keyInfo().limit.toFixed(2)} limit is used up, so OpenRouter will turn steps away.`);
  const b = el('button', 'btn-quiet sm budget-reconnect', 'Raise the limit');
  b.type = 'button';
  b.dataset.limit = String(keyInfo().limit);
  box.replaceChildren(p, b);
}

/* ----------------------------------------------------------------- key ---- */
function paintKey() {
  $('key-dot').classList.toggle('set', !!state.key);
  $('key-btn-label').textContent = state.key ? 'Connected' : 'Connect';
  $('tagline').textContent = state.key ? '' : ' — connect your OpenRouter account';
  // Until there is a connection, Ask the room is greyed out and Connect stands beside it.
  $('run').disabled = !state.key;
  $('ask-needs').hidden = !!state.key;
  if (state.key) $('run').removeAttribute('aria-describedby'); else $('run').setAttribute('aria-describedby', 'ask-needs');
}
function keyState() {
  $('key-state').textContent = state.key
    ? (state.remembered ? 'Connected. The key is kept in this browser.' : 'Connected, for this tab only.')
    : state.badStoredKey ? 'The key saved in this browser has a character a key cannot contain, ' +
      'so it is not used. Connect again, or paste the whole key.' : 'Not connected yet.';
}
/** A key goes in a request header, which takes plain printable characters only. */
const keyOk = k => /^[\x21-\x7e]+$/.test(k);
const KEY_BAD = 'That key has a character a key cannot contain (a space, or "…" from a shortened ' +
  'copy). Copy the whole key again from openrouter.ai/keys.';

/** The dialog first asks how to connect, then shows only that way: sign in, or paste a key. */
function setKeyStage(stage) {
  $('key-form').dataset.stage = stage;
  if (stage === 'signin') $('connect-or').focus();
  else if (stage === 'paste') $('key').focus();
  else if (state.key) $('key-close').focus();
  else $('pick-signin').focus();
}

function openKey(msg, stage = 'choose') {
  $('key-dialog').returnValue = '';          // a previous Save must not count for this opening
  $('key').value = state.key;
  // Staying connected is the default for a new key (the design's "stay connected on this
  // device" choice); an existing key keeps whatever was chosen for it.
  $('remember').checked = state.key ? state.remembered : true;
  keyState();
  if (msg) $('key-state').textContent = msg;
  // Disconnect whenever there is something to forget, a stored key that cannot be used included.
  $('clear-key').hidden = !state.key && !state.badStoredKey;
  $('key-dialog').showModal();
  setKeyStage(stage);
}
function loadPrefs() {
  try {
    const k = localStorage.getItem(LS_KEY);
    // A stored key that cannot be sent is not used; the key dialog says why when opened.
    if (k && keyOk(k)) { state.key = k; state.remembered = true; }
    else if (k) state.badStoredKey = true;
    const t = JSON.parse(localStorage.getItem(LS_TEAM) || 'null');
    if (Array.isArray(t) && t.length && t.every(id => E.SEAT[id])) state.team = t;
    const s = localStorage.getItem(LS_SYNTH);
    if (s && E.SEAT[s]) state.synthPick = s;
    const d = JSON.parse(localStorage.getItem(LS_INSTR) || 'null');
    if (d && typeof d === 'object') {
      for (const [k, v] of Object.entries(d)) if (KEY_INFO[k] && typeof v === 'string') state.defaults[k] = v;
    }
  } catch (_) { /* private mode, or storage blocked — memory-only is a fine fallback */ }
}

/** The app has three screens; exactly one is ever visible. */
function showView(name) {
  // Leaving a conversation for the ask page leaves its edits for the next step behind:
  // they belonged to that conversation, by whichever route the ask page is reached.
  if (name === 'ask' && state.pendingFor && state.pendingFor !== 'ask') {
    state.pending = {};
    state.pendingFor = null;
  }
  for (const v of ['ask', 'run', 'how']) $(v + '-view').hidden = (v !== name);
  paintPending();
  window.scrollTo({ top: 0, behavior: 'auto' });
}

/* -------------------------------------------------------------- wiring ---- */
function wireHistory() {
  $('private').disabled = true;                   // until initHistory has read the saved setting
  $('private').indeterminate = true;              // shown as unknown, not as off, meanwhile
  $('open-history').addEventListener('click', () =>
    (document.body.classList.contains('history-open') ? closeHistory() : openHistory()));
  $('hist-close').addEventListener('click', closeHistory);
  $('hist-scrim').addEventListener('click', closeHistory);
  addEventListener('keydown', e => { if (e.key === 'Escape') closeHistory(); });
  $('hist-new').addEventListener('click', () => {
    if (state.controller && state.busy) return;
    if (state.conv && state.conv.private) clearQuestionOf(state.conv.question);
    state.pending = {};
    paintPending();
    closeHistory();
    showView('ask');
    $('question').focus();
  });
  $('private').addEventListener('change', () => setPrivate($('private').checked));
  $('save-private').addEventListener('click', async () => {
    const conv = state.conv;
    if (!conv) return;
    delete conv.private;
    delete conv.unsaved;
    await persist(conv);
    // The private mark and its Save button stay until the conversation is really stored.
    if (conv.unsaved || conv.saveFailed) conv.private = true;
    paintPrivate();
    renderHistory();
  });
  $('hist-export').addEventListener('click', exportAll);
  $('hist-import').addEventListener('click', () => $('hist-file').click());
  $('hist-file').addEventListener('change', () => { importFile($('hist-file').files[0]); $('hist-file').value = ''; });
  $('hist-clear').addEventListener('click', deleteAll);
}

function buildTeam() {
  const box = $('team');
  box.textContent = '';
  for (const s of E.SEATS) {
    const b = el('button', `member seat-${s.id}`);
    b.type = 'button';
    b.setAttribute('aria-pressed', String(state.team.includes(s.id)));
    b.append(el('span', 'dot'), el('span', null, s.short), el('span', 'vendor', s.vendor));
    b.addEventListener('click', () => {
      const on = state.team.includes(s.id);
      if (on && state.team.length === 1) return;          // somebody has to be in the room
      state.team = on ? state.team.filter(x => x !== s.id)
                      : E.SEATS.map(x => x.id).filter(x => x === s.id || state.team.includes(x));
      b.setAttribute('aria-pressed', String(!on));
      try { localStorage.setItem(LS_TEAM, JSON.stringify(state.team)); } catch (_) {}
      fillAskPicker();
    });
    box.appendChild(b);
  }
  box.appendChild(el('span', 'team-note', 'click to seat or unseat'));
}

function wireModes() {
  const segs = [...document.querySelectorAll('.seg-b')];
  const pick = btn => {
    state.mode = btn.dataset.mode;
    segs.forEach(b => {
      const on = b === btn;
      b.setAttribute('aria-checked', String(on));
      b.tabIndex = on ? 0 : -1;          // roving tabindex: one stop for the group
    });
    fillAskPicker();
  };
  segs.forEach((btn, i) => {
    btn.tabIndex = btn.getAttribute('aria-checked') === 'true' ? 0 : -1;
    btn.addEventListener('click', () => pick(btn));
    btn.addEventListener('keydown', e => {
      const d = { ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 }[e.key];
      let next = null;
      if (d) next = segs[(i + d + segs.length) % segs.length];
      else if (e.key === 'Home') next = segs[0];
      else if (e.key === 'End') next = segs[segs.length - 1];
      if (!next) return;
      e.preventDefault();
      pick(next);
      next.focus();
    });
  });
}

function init() {
  // One address keeps one browser storage. The default Azure hostname serves the same
  // files, so send it to the real one rather than let it grow a separate copy.
  if (/\.azurestaticapps\.net$/.test(location.hostname)) {
    location.replace('https://roomofmodels.site' + location.pathname + location.search + location.hash);
    return;
  }
  loadPrefs();
  buildTeam();
  wireModes();
  fillAskPicker();
  wireHistory();
  state.historyReady = initHistory().catch(() => {});
  refreshKeyInfo();
  // Closing the page mid-answer, or before an answer is saved, would lose it: ask first.
  addEventListener('beforeunload', e => {
    if (state.busy || savesPending > 0) { e.preventDefault(); e.returnValue = ''; }
  });
  $('connect-or').addEventListener('click', connectOpenRouter);
  // Enter in the spending limit means "connect"; Enter in the key box means "use this key".
  $('connect-limit').addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); connectOpenRouter(); }
  });
  $('key').addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); $('save-key').click(); }
  });
  $('pick-signin').addEventListener('click', () => setKeyStage('signin'));
  $('pick-paste').addEventListener('click', () => setKeyStage('paste'));
  document.querySelectorAll('[data-back]').forEach(b => b.addEventListener('click', () => {
    $('key-state').textContent = '';
    keyState();
    setKeyStage('choose');
  }));
  $('ask-connect').addEventListener('click', () => openKey());
  finishConnect();
  // An installed app keeps its storage longer, so suggest it when the page runs in a tab.
  if (!matchMedia('(display-mode: standalone)').matches && !navigator.standalone) $('hist-install').hidden = false;
  $('synth-seat').addEventListener('change', () => paintNext());
  $('synth-ask').addEventListener('change', () => rememberSynth($('synth-ask').value));

  $('run').addEventListener('click', start);
  $('question').addEventListener('keydown', e => { if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') start(); });

  $('do-review').addEventListener('click', () => barStep({ kind: 'review', note: reviewNote() }));
  $('do-revise').addEventListener('click', () => barStep({ kind: 'revise', note: NOTES.revise }));
  $('do-synth').addEventListener('click', () => barStep({ kind: 'synth', seat: $('synth-seat').value }));
  $('open-instr').addEventListener('click', openInstrEdit);
  document.querySelectorAll('.step-say').forEach(b => b.addEventListener('click', () => openStepInstr(b.dataset.step)));
  $('open-instr-ask').addEventListener('click', openInstrEdit);
  $('discard-pending').addEventListener('click', () => { state.pending = {}; paintPending(); });
  $('discard-pending-ask').addEventListener('click', () => { state.pending = {}; paintPending(); });
  $('synth-seat').addEventListener('change', () => rememberSynth($('synth-seat').value));
  const sendRoom = () => {
    const text = $('say').value.trim();
    if (!text) { $('say').focus(); return; }
    doStep({ kind: 'room', text, note: NOTES.room }).then(step => {
      if (step && E.received(step)) { $('say').value = ''; openSay(false); paintNext(); }
      else if (step) state.retained = { conv: state.conv.id, step: step.id, text };
    });
  };
  $('do-room').addEventListener('click', sendRoom);
  $('do-send').addEventListener('click', () => {
    // Opens the box; pressed again on an empty box, closes it. Words in it keep it open.
    const open = $('say-box').hidden || !!$('say').value.trim();
    openSay(open);
    if (open) $('say').focus();
  });
  $('say').addEventListener('input', paintNext);
  $('say').addEventListener('keydown', e => { if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') sendRoom(); });

  $('open-key').addEventListener('click', () => openKey());
  $('open-privacy').addEventListener('click', () => $('privacy-dialog').showModal());
  document.querySelectorAll('[data-download]').forEach(b => b.addEventListener('click', exportOne));
  document.querySelectorAll('[data-pdf]').forEach(b => b.addEventListener('click', savePdf));

  // Notices are created mid-run, so their buttons are handled by delegation.
  document.addEventListener('click', e => {
    const b = e.target.closest('.diag');
    if (b && state.conv) copyDiagnostics(b);
    const all = e.target.closest('.retry-all');
    if (all && state.conv) {
      const st = state.conv.steps.find(x => x.id === all.dataset.step);
      if (st) retryAll(st);
    }
    const again = e.target.closest('.budget-reconnect');
    if (again) {
      // Suggest twice the limit (the key's now, or the one that was reached), at least $20.
      const old = Math.max(Number(again.dataset.limit) || 0, (keyInfo() && keyInfo().limit) || 0);
      const c = state.conv;
      const back = c && !c.private && !c.unsaved && state.historyOk;
      const retry = !!again.closest('.notice');
      openKey('Sign in to OpenRouter again to make a new key with a higher limit. ' + (back
        ? `Signing in leaves this page; you come back to this conversation${retry ? ', then press Try again' : ''}.`
        : 'Signing in leaves this page, and this conversation is not saved in this browser, so it will not be ' +
          'here when you come back. To keep it, raise this key’s limit at openrouter.ai instead.'), 'signin');
      $('connect-limit').value = String(Math.max(20, old > 0 ? Math.ceil(old * 2) : 20));
    }
  });
  $('stop').addEventListener('click', () => {
    if (state.controller) state.controller.abort();
    $('stop').disabled = true;
  });
  $('restart').addEventListener('click', () => {
    if (state.controller) state.controller.abort();
    // A private question does not wait on the ask page to be asked again, and saved.
    if (state.conv && state.conv.private) clearQuestionOf(state.conv.question);
    // An edit for the next step belonged to the conversation being left; it does not follow
    // into a new one. Saved defaults do. (showView clears it.)
    showView('ask');
    $('question').focus();
  });

  // "How it works" never disturbs a conversation — the run view keeps updating behind it.
  $('open-how').addEventListener('click', () => showView('how'));
  $('how-back').addEventListener('click', () => showView(state.conv ? 'run' : 'ask'));
  $('how-start').addEventListener('click', () => { showView('ask'); $('question').focus(); });

  $('clear-key').addEventListener('click', () => {
    // Disconnecting stops anything still running on this key (a Directed run would otherwise
    // go on to its later rounds with it).
    if (state.busy && state.controller) state.controller.abort();
    state.badStoredKey = false;
    state.key = '';
    state.keyInfo = null;
    paintKeyInfo();
    state.remembered = false;
    try { localStorage.removeItem(LS_KEY); } catch (_) {}
    paintKey();
    $('key-dialog').close('cleared');
  });
  // A key is sent in a request header, which takes plain printable characters only. A key
  // pasted with a "…" or a space would fail every request inside this page, so say so now.
  // A pasted key replaces nothing until it looks like an OpenRouter key and OpenRouter
  // accepts it. Saving is done here; the dialog closes only once the key is in use.
  $('save-key').addEventListener('click', async e => {
    e.preventDefault();
    const k = $('key').value.trim();
    const say = m => { $('key-state').textContent = m; $('key').focus(); };
    if (!k) return say('Paste a key first, or go back and sign in instead.');
    if (!keyOk(k)) return say(KEY_BAD);
    if (!/^sk-or-[\x21-\x7e]{16,}$/.test(k)) return say('That does not look like an OpenRouter key: they start with sk-or- and are much longer. Copy it again from openrouter.ai/keys.');
    const btn = $('save-key');
    btn.disabled = true;
    say('Checking the key with OpenRouter…');
    let verdict = 'unchecked';
    try {
      const res = await fetch('https://openrouter.ai/api/v1/key', { headers: { Authorization: `Bearer ${k}` } });
      verdict = res.ok ? 'ok' : (res.status === 401 || res.status === 403) ? 'refused' : 'unchecked';
    } catch (_) { /* offline, or the check itself failed: the key is used, unchecked */ }
    btn.disabled = false;
    if (verdict === 'refused') return say('OpenRouter did not accept that key. Check it at openrouter.ai/keys, or go back and sign in instead.');
    state.badStoredKey = false;
    state.key = k;
    state.remembered = $('remember').checked;
    let kept = true;
    try {
      if (state.remembered) localStorage.setItem(LS_KEY, k); else localStorage.removeItem(LS_KEY);
    } catch (_) { kept = false; state.remembered = false; }
    paintKey();
    $('key-dialog').close('saved');
    state.keyInfo = null;
    refreshKeyInfo();
    if (!kept || verdict === 'unchecked') {
      openKey(!kept ? 'Connected, for this tab only: this browser would not keep the key.'
        : 'Connected. OpenRouter could not be reached to check the key, so the first answer will tell.');
    }
  });
  $('key-dialog').addEventListener('close', () => {
    paintKey();
    // F3: if the button that opened the dialog has just been hidden, focus goes to Ask.
    const f = document.activeElement;
    if (state.key && !$('ask-view').hidden && (!f || f === document.body || f.closest('[hidden]'))) $('run').focus();
  });

  // Condense the header once the page moves; also switches on its hairline rule.
  const bar = document.querySelector('.bar');
  const onScroll = () => bar.classList.toggle('scrolled', window.scrollY > 8);
  addEventListener('scroll', onScroll, { passive: true });
  onScroll();

  paintKey();
}

document.addEventListener('DOMContentLoaded', init);
