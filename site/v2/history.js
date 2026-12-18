/* Room of Models, version 2 — history.
 *
 * Conversations are kept in this browser's own database (IndexedDB) and nowhere else.
 * The page may connect only to openrouter.ai (the Content-Security-Policy), so history
 * cannot be uploaded even by a bug. No DOM in this file: test/history.mjs drives it in
 * node with a memory backend.
 *
 *   Storage   one small interface — list, read, write, remove — over a backend (D10).
 *             IndexedDB is the first backend; another store could be a second.
 *   Zip       export one conversation or all of them as a zip with no script in it (D7):
 *             the transcript as a web page, the same as plain text, and the data file.
 *   Import    reads only the data file, and treats it as untrusted: every field is
 *             checked and rebuilt, and rendering escapes it like model text.
 */
'use strict';

const HISTORY_DB = 'room-of-models';
const TITLE_CHARS = 60;

/* -------------------------------------------------------------- backends ---- */

/** IndexedDB: one database, two stores — conversations and settings. */
function idbBackend(name = HISTORY_DB) {
  let opening = null;
  const open = () => opening || (opening = new Promise((resolve, reject) => {
    const req = indexedDB.open(name, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('conversations')) db.createObjectStore('conversations', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('settings')) db.createObjectStore('settings', { keyPath: 'key' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error('the history database is open in an older tab'));
  }));
  const tx = async (store, mode, fn) => {
    const db = await open();
    return new Promise((resolve, reject) => {
      const t = db.transaction(store, mode);
      const s = t.objectStore(store);
      let out;
      const req = fn(s);
      if (req) req.onsuccess = () => { out = req.result; };
      t.oncomplete = () => resolve(out);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error || new Error('aborted'));
    });
  };
  return {
    all: store => tx(store, 'readonly', s => s.getAll()),
    get: (store, key) => tx(store, 'readonly', s => s.get(key)),
    put: (store, value) => tx(store, 'readwrite', s => s.put(value)),
    del: (store, key) => tx(store, 'readwrite', s => s.delete(key)),
    /** Read a record and decide what to write, in one transaction: another tab cannot slip
     *  a write in between. fn(prev) returns { value } to write, or anything else to leave it. */
    update: async (store, key, fn) => {
      const db = await open();
      return new Promise((resolve, reject) => {
        const t = db.transaction(store, 'readwrite');
        const s = t.objectStore(store);
        let out;
        const g = s.get(key);
        g.onsuccess = () => {
          try { out = fn(g.result); if (out && out.value !== undefined) s.put(out.value); }
          catch (e) { out = { error: e }; t.abort(); }
        };
        t.oncomplete = () => resolve(out);
        t.onerror = () => reject(t.error);
        t.onabort = () => reject((out && out.error) || t.error || new Error('aborted'));
      });
    },
  };
}

/** A backend in memory: for tests, and as the fallback when the browser keeps nothing. */
function memoryBackend() {
  const stores = { conversations: new Map(), settings: new Map() };
  const keyOf = (store, v) => (store === 'settings' ? v.key : v.id);
  const copy = v => (v === undefined ? v : structuredClone(v));
  return {
    all: async store => [...stores[store].values()].map(copy),
    get: async (store, key) => copy(stores[store].get(key)),
    put: async (store, value) => { stores[store].set(keyOf(store, value), copy(value)); },
    del: async (store, key) => { stores[store].delete(key); },
    update: async (store, key, fn) => {
      const out = fn(copy(stores[store].get(key)));
      if (out && out.value !== undefined) stores[store].set(key, copy(out.value));
      return out;
    },
  };
}

/* ------------------------------------------------------------- the store ---- */

/**
 * The storage interface (D10). Every write stamps a revision and a time, so a backing
 * store added later can tell which copy is newer. Deleting leaves a marker holding only
 * the id, the revision and the time: the conversation itself is gone.
 */
function makeStore(backend) {
  return {
    /** Saved conversations, newest first, without their contents. */
    async list() {
      const all = await backend.all('conversations');
      return all.filter(c => !c.deleted)
        .map(c => ({ id: c.id, title: c.title, updated: c.updated, rev: c.rev, mode: c.mode, steps: c.steps.length }))
        .sort((a, b) => (a.updated < b.updated ? 1 : a.updated > b.updated ? -1 : 0));
    },
    async read(id) {
      const c = await backend.get('conversations', id);
      return c && !c.deleted ? c : null;
    },
    /** Save a conversation as it is now, on top of the copy it was read from. If the stored
     *  copy has moved on since (another tab continued it, or deleted it), nothing is written
     *  and the error says which: a stale tab never undoes a deletion or a newer answer. */
    async write(conv) {
      const value = JSON.parse(JSON.stringify(conv));
      delete value.private;
      const out = await backend.update('conversations', conv.id, prev => {
        if (prev && prev.deleted) return { conflict: 'deleted' };
        if (prev && (prev.rev || 0) !== (conv.rev || 0)) return { conflict: 'changed' };
        value.rev = (prev ? prev.rev || 0 : 0) + 1;
        value.updated = new Date().toISOString();
        return { value };
      });
      if (out.conflict) { const e = new Error(`conversation ${out.conflict} elsewhere`); e.conflict = out.conflict; throw e; }
      conv.rev = out.value.rev;
      conv.updated = out.value.updated;
      return conv.rev;
    },
    /** Bring in a copy from an export, as it was: its revision and its dates are kept, so the
     *  history keeps its order and a later copy can be told from an earlier one. A copy no
     *  newer than one already here is left out. Importing is how a deleted one comes back. */
    async restore(conv) {
      const value = JSON.parse(JSON.stringify(conv));
      delete value.private;
      const out = await backend.update('conversations', conv.id, prev => {
        if (prev && !prev.deleted && (prev.rev || 0) >= (conv.rev || 0)) return { kept: true };
        if (prev && prev.deleted) value.rev = Math.max(conv.rev || 0, (prev.rev || 0) + 1);
        if (!value.updated) value.updated = new Date().toISOString();
        return { value, added: true };
      });
      return !!out.added;
    },
    async remove(id) {
      await backend.update('conversations', id, prev => ({
        value: { id, deleted: true, rev: (prev ? prev.rev || 0 : 0) + 1, updated: new Date().toISOString() },
      }));
    },
    async removeAll() {
      for (const c of await backend.all('conversations')) if (!c.deleted) await this.remove(c.id);
    },
    async getSetting(key, fallback) {
      const s = await backend.get('settings', key);
      return s === undefined ? fallback : s.value;
    },
    async setSetting(key, value) { await backend.put('settings', { key, value }); },
  };
}

/** A title for the list: the first 60 characters of the question (no model call). */
function titleFor(question) {
  const q = String(question || '').replace(/\s+/g, ' ').trim();
  return q.length > TITLE_CHARS ? q.slice(0, TITLE_CHARS - 1).trimEnd() + '…' : q || 'Untitled';
}

/* ------------------------------------------------- reading untrusted data ----
 * A data file can come from anywhere. sanitizeConversation rebuilds a conversation
 * from it field by field, keeping only what the engine writes, with the types the
 * engine writes. Anything else is dropped. A conversation that cannot be rebuilt is
 * refused whole rather than half-loaded.
 */
const STEP_KINDS = ['ask', 'review', 'revise', 'room', 'reply', 'synth'];
const RESTATES = [false, true, 'restate', 'restate, blind'];
// The prompts each kind of step can have sent: a turn claiming another is refused.
const PROMPTS_BY_KIND = {
  ask: ['ask'], room: ['room_message', 'room_message, room revealed'],
  reply: ['reply', 'reply, room revealed'], review: ['critique', 'reconsider', 'exchange'],
  revise: ['revise', 'revise, first sight', 'revise, nothing new'], synth: ['synthesis'],
};
// Limits are far above anything the page writes, so a real conversation is never cut; a
// value over one is refused rather than silently shortened.
const LIMIT = 2000000;
const str = (v, max = LIMIT) => (typeof v === 'string' && v.length <= max ? v : '');
const tooLong = (v, max = LIMIT) => typeof v === 'string' && v.length > max;
const isoOk = v => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(v) ? v : '';
const num0 = v => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const idOk = (v, prefix) => typeof v === 'string' && new RegExp(`^${prefix}\\d{1,9}$`).test(v);

function sanitizeMeta(m) {
  if (!m || typeof m !== 'object' || Array.isArray(m)) return null;
  const out = {
    model: str(m.model, 200), ok: m.ok === true,
    usage: null, finish: typeof m.finish === 'string' ? m.finish.slice(0, 40) : null,
    provider: typeof m.provider === 'string' ? m.provider.slice(0, 200) : null,
    citations: Array.isArray(m.citations) ? m.citations.filter(u => typeof u === 'string').slice(0, 200).map(u => u.slice(0, 2000)) : [],
    latency: num0(m.latency),
  };
  if (m.usage && typeof m.usage === 'object') {
    out.usage = {};
    for (const k of ['prompt_tokens', 'completion_tokens', 'total_tokens', 'cost']) {
      if (num0(m.usage[k]) !== null) out.usage[k] = m.usage[k];
    }
  }
  if (typeof m.error === 'string') out.error = m.error.slice(0, 2000);
  if (m.aborted === true) out.aborted = true;
  if (num0(m.http) !== null) out.http = m.http;
  if (typeof m.served === 'string') out.served = m.served.slice(0, 200);
  // What Copy diagnostics reports: kept, bounded.
  if (typeof m.errorBody === 'string') out.errorBody = m.errorBody.slice(0, 1500);
  if (num0(m.errorAfterChars) !== null) out.errorAfterChars = m.errorAfterChars;
  if (m.errorDetail && typeof m.errorDetail === 'object') {
    try { const j = JSON.stringify(m.errorDetail); if (j.length <= 4000) out.errorDetail = JSON.parse(j); } catch (_) {}
  }
  return out;
}

const FAILED_FINISHES = ['length', 'error', 'content_filter'];

function sanitizeConversation(raw, E, info = {}) {
  const seatOk = id => typeof id === 'string' && Object.hasOwn(E.SEAT, id);
  const keyOk = k => typeof k === 'string' && Object.hasOwn(E.BUILTIN, k);
  if (!raw || typeof raw !== 'object' || raw.format !== E.FORMAT) return null;
  if (typeof raw.id !== 'string' || !/^c[a-z0-9]{4,40}$/.test(raw.id)) return null;
  const team = Array.isArray(raw.team) ? E.SEATS.map(s => s.id).filter(id => raw.team.includes(id)) : [];
  if (!team.length || typeof raw.question !== 'string' || !raw.question.trim() || tooLong(raw.question)) return null;
  const conv = {
    format: E.FORMAT, id: raw.id, created: isoOk(raw.created), question: raw.question,
    // The date the models are told is worked out from the checked creation time, never taken
    // as text from the file: it goes into every system prompt.
    date: dateLine(isoOk(raw.created)), mode: raw.mode === 'directed' ? 'directed' : 'converse', team,
    models: {}, steps: [], seq: 0, title: str(raw.title, 400) || titleFor(raw.question),
    rev: Number.isInteger(raw.rev) && raw.rev > 0 && raw.rev < 1e9 ? raw.rev : 0, updated: isoOk(raw.updated),
  };
  for (const id of team) conv.models[id] = str(raw.models && raw.models[id], 200) || E.SEAT[id].model;
  const ids = new Set();
  const earlier = new Set();       // everything a turn could have been shown: earlier items only
  let seq = 0;
  let askId = null;
  const bump = id => { const n = parseInt(id.slice(1), 10); if (n > seq) seq = n; };
  for (const s of Array.isArray(raw.steps) ? raw.steps : []) {
    if (!s || !STEP_KINDS.includes(s.kind) || !idOk(s.id, 's') || ids.has(s.id)) return null;
    if (s.kind === 'ask' && (askId || conv.steps.length)) return null;   // one Ask, and first
    if (s.kind !== 'ask' && !askId) return null;
    if (tooLong(s.text) || tooLong(s.userNote)) return null;
    ids.add(s.id); bump(s.id);
    if (s.kind === 'ask') askId = s.id;
    const step = {
      id: s.id, kind: s.kind, name: str(s.name, 200) || E.STEP_NAMES[s.kind], note: str(s.note, 4000),
      text: str(s.text), seat: seatOk(s.seat) ? s.seat : null,
      parent: idOk(s.parent, 't') ? s.parent : null,
      instruction: ['critique', 'reconsider', 'exchange'].includes(s.instruction) ? s.instruction : null,
      // Only steps that send an instruction carry a note, as on the live page.
      userNote: ['review', 'revise', 'synth'].includes(s.kind) ? str(s.userNote) : '', started: isoOk(s.started), turns: [],
      done: true,
    };
    if ((s.kind === 'reply' || s.kind === 'synth') && !step.seat) return null;
    if (s.stopped === true) step.stopped = true;
    if (s.revealedOnly === true && s.kind === 'review') step.revealedOnly = true;
    if (s.sent && typeof s.sent === 'object' && !Array.isArray(s.sent)) {
      step.sent = {};
      for (const [k, v] of Object.entries(s.sent)) {
        if (!keyOk(k) || typeof v !== 'string') continue;
        // A wording too long, or one that would repeat inserted material many times over, is
        // not something the page writes: refuse the file rather than send it.
        if (tooLong(v) || placeholderRepeats(v) > 3) return null;
        step.sent[k] = v;
      }
    }
    // Which wordings were edited when it was sent. Only ever adds a mark (editedKeys).
    if (Array.isArray(s.edited) && step.sent) step.edited = [...new Set(s.edited.filter(k => keyOk(k) && k in step.sent))].sort();
    let interrupted = false;
    const seatsHere = new Set();
    for (const t of Array.isArray(s.turns) ? s.turns : []) {
      if (!t || !idOk(t.id, 't') || ids.has(t.id) || !seatOk(t.seat) || seatsHere.has(t.seat)) return null;
      // A turn's model must come from its seat's company: a file that moves answers between
      // seats does not describe a conversation this page could have had.
      const vendorOf = m => String(m || '').split('/')[0];
      if (t.model && vendorOf(t.model) !== vendorOf(E.SEAT[t.seat].model)) return null;
      if (tooLong(t.text)) return null;
      ids.add(t.id); bump(t.id); seatsHere.add(t.seat);
      const f = t.frame || {};
      if (!keyOk(f.prompt) || !PROMPTS_BY_KIND[s.kind].includes(f.prompt) || !Array.isArray(f.shown)) return null;
      // A frame may name only what that kind of step could have sent: an Ask shows only its
      // question; a follow-up or reply only itself and the question; a cross review or revise
      // only earlier items, never the model's own answers; a synthesis keeps none.
      const shown = [...new Set(f.shown.filter(x => typeof x === 'string'))];
      let frameShown;
      if (s.kind === 'ask') frameShown = [s.id];
      else if (s.kind === 'room' || s.kind === 'reply') frameShown = shown.filter(x => x === askId || x === s.id);
      else if (s.kind === 'synth') frameShown = [];
      else frameShown = shown.filter(x => earlier.has(x) && !ownTurn(conv, x, t.seat)).slice(0, 5000);
      const restated = s.kind === 'ask' || s.kind === 'synth' ? false : RESTATES.includes(f.restated) ? f.restated : false;
      const meta = sanitizeMeta(t.meta);
      const text = str(t.text);
      const turn = {
        id: t.id, seat: t.seat, model: str(t.model, 200) || E.SEAT[t.seat].model,
        frame: { prompt: f.prompt, shown: frameShown, restated },
        text,
        // A turn counts as answered only with the same evidence the live page requires: text,
        // a finish reason that is not a failure, no error, and not stopped.
        ok: t.ok === true && !!meta && meta.ok === true && !!text.trim() && !meta.error && !meta.aborted &&
            typeof meta.finish === 'string' && !!meta.finish.trim() && !FAILED_FINISHES.includes(meta.finish) &&
            meta.errorAfterChars == null && !meta.errorDetail,
        meta,
      };
      // A turn still in flight when the tab closed never finished: it is a failure (A7).
      if (t.pending === true || !turn.meta) {
        turn.ok = false;
        turn.meta = turn.meta || { model: turn.model, ok: false, usage: null, finish: null, provider: null, citations: [], latency: null };
        turn.meta.ok = false;
        turn.meta.error = 'interrupted — the page closed before this answer finished';
        interrupted = true;
      }
      if (Array.isArray(t.attempts)) {
        turn.attempts = t.attempts.slice(0, 1000).map(x => ({ meta: sanitizeMeta(x && x.meta), received: !!(x && x.received === true) }))
          .filter(x => x.meta);
      }
      step.turns.push(turn);
    }
    if (interrupted) { step.stopped = true; info.interrupted = true; }
    conv.steps.push(step);
    if (s.kind === 'ask' || s.kind === 'room' || s.kind === 'reply') earlier.add(s.id);
    for (const t of step.turns) earlier.add(t.id);
  }
  // Every reference must point at something in this conversation.
  const turnIds = new Set(conv.steps.flatMap(s => s.turns.map(t => t.id)));
  for (const s of conv.steps) if (s.kind === 'reply' && !turnIds.has(s.parent)) return null;
  // The id counter comes from the ids themselves, never from the file, and must leave room.
  if (seq >= 1e8) return null;
  conv.seq = seq;
  // What each model was shown is never taken from the file: it is worked out again, step by
  // step, by the same planning the live page uses. A file that claims something else is
  // corrected; one whose turns could not have happened is refused. So a reopened or imported
  // conversation keeps blindness (A6) and failure exclusion (A7) whatever the file says.
  return recheckFrames(conv, E);
}

function dateLine(iso) {
  const d = iso ? new Date(iso) : new Date();
  return d.toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
}

function placeholderRepeats(tpl) {
  const counts = {};
  let most = 0;
  for (const m of String(tpl).matchAll(/\{([a-z][a-z ]*)\}/g)) most = Math.max(most, counts[m[1]] = (counts[m[1]] || 0) + 1);
  return most;
}

function recheckFrames(conv, E) {
  const built = Object.assign({}, conv, { steps: [] });
  for (const st of conv.steps) {
    const probe = structuredClone(built);
    const { sends } = E.planStep(probe, {
      id: st.id, kind: st.kind, text: st.text, seat: st.seat, parent: st.parent,
      instruction: st.instruction, revealedOnly: st.revealedOnly, userNote: st.userNote,
      instructions: st.sent || {}, name: st.name, note: st.note,
    });
    const planned = Object.fromEntries(sends.map(x => [x.seat, x.frame]));
    for (const t of st.turns) {
      if (!planned[t.seat]) return null;          // this model could not have been asked here
      t.frame = planned[t.seat];
    }
    built.steps.push(st);
  }
  return built;
}

function ownTurn(conv, id, seat) {
  for (const s of conv.steps) for (const t of s.turns) if (t.id === id) return t.seat === seat;
  return false;
}

/* ------------------------------------------------------------------- zip ----
 * A zip with every file stored uncompressed: small code, no library, and readable by
 * every unzip tool. The reader also accepts deflated entries, so a zip that someone
 * re-packed can still be imported.
 */
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(bytes) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

/** files: [{ name, text }] -> Uint8Array of a zip archive. */
function makeZip(files, when = new Date()) {
  const enc = new TextEncoder();
  const time = (when.getHours() << 11) | (when.getMinutes() << 5) | (when.getSeconds() >> 1);
  const date = ((when.getFullYear() - 1980) << 9) | ((when.getMonth() + 1) << 5) | when.getDate();
  const chunks = [], central = [];
  let offset = 0;
  for (const f of files) {
    const name = enc.encode(f.name), data = enc.encode(f.text), crc = crc32(data);
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true); local.setUint16(4, 20, true); local.setUint16(6, 0x0800, true);
    local.setUint16(8, 0, true); local.setUint16(10, time, true); local.setUint16(12, date, true);
    local.setUint32(14, crc, true); local.setUint32(18, data.length, true); local.setUint32(22, data.length, true);
    local.setUint16(26, name.length, true); local.setUint16(28, 0, true);
    const cen = new DataView(new ArrayBuffer(46));
    cen.setUint32(0, 0x02014b50, true); cen.setUint16(4, 20, true); cen.setUint16(6, 20, true);
    cen.setUint16(8, 0x0800, true); cen.setUint16(10, 0, true); cen.setUint16(12, time, true);
    cen.setUint16(14, date, true); cen.setUint32(16, crc, true); cen.setUint32(20, data.length, true);
    cen.setUint32(24, data.length, true); cen.setUint16(28, name.length, true);
    cen.setUint32(42, offset, true);
    chunks.push(new Uint8Array(local.buffer), name, data);
    central.push(new Uint8Array(cen.buffer), name);
    offset += 30 + name.length + data.length;
  }
  const cdSize = central.reduce((n, c) => n + c.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, files.length, true); end.setUint16(10, files.length, true);
  end.setUint32(12, cdSize, true); end.setUint32(16, offset, true);
  const all = chunks.concat(central, [new Uint8Array(end.buffer)]);
  const out = new Uint8Array(all.reduce((n, c) => n + c.length, 0));
  let p = 0;
  for (const c of all) { out.set(c, p); p += c.length; }
  return out;
}

const ZIP_LIMIT = 256 * 1024 * 1024;  // one entry: refuse anything that unpacks larger

/** The entries of a zip, by name -> async () => text. Only reads what is asked for. */
function readZip(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let eocd = -1;
  for (let i = b.length - 22; i >= Math.max(0, b.length - 22 - 65535); i--) {
    if (v.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('This is not a zip file.');
  const count = v.getUint16(eocd + 10, true);
  let p = v.getUint32(eocd + 16, true);
  const dec = new TextDecoder('utf-8', { fatal: false });
  const entries = {};
  for (let n = 0; n < count; n++) {
    if (p + 46 > b.length || v.getUint32(p, true) !== 0x02014b50) throw new Error('The zip file is damaged.');
    const method = v.getUint16(p + 10, true);
    const crc = v.getUint32(p + 16, true);
    const size = v.getUint32(p + 20, true), usize = v.getUint32(p + 24, true);
    const nlen = v.getUint16(p + 28, true), xlen = v.getUint16(p + 30, true), clen = v.getUint16(p + 32, true);
    const at = v.getUint32(p + 42, true);
    const name = dec.decode(b.subarray(p + 46, p + 46 + nlen));
    p += 46 + nlen + xlen + clen;
    entries[name] = async () => {
      if (usize > ZIP_LIMIT || size > ZIP_LIMIT) throw new Error(`${name} is too large to import.`);
      if (v.getUint32(at, true) !== 0x04034b50) throw new Error('The zip file is damaged.');
      const start = at + 30 + v.getUint16(at + 26, true) + v.getUint16(at + 28, true);
      const raw = b.subarray(start, start + size);
      // A damaged file must not be imported as if it were whole.
      const whole = bytes => {
        if (bytes.length !== usize || crc32(bytes) !== crc) throw new Error(`${name} is damaged (its checksum does not match).`);
        return dec.decode(bytes);
      };
      if (method === 0) return whole(raw);
      if (method !== 8) throw new Error(`${name} uses a compression this page cannot read.`);
      const stream = new Blob([raw]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
      const reader = stream.getReader();
      const parts = [];
      let total = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.length;
        if (total > ZIP_LIMIT) { reader.cancel(); throw new Error(`${name} is too large to import.`); }
        parts.push(value);
      }
      return whole(new Uint8Array(await new Blob(parts).arrayBuffer()));
    };
  }
  return entries;
}

/* ------------------------------------------------------------- export ---- */

/** The same conversation as plain text: for reading anywhere, and for search. */
function transcriptText(conv, E) {
  const L = [];
  const rule = '-'.repeat(60);
  L.push('ROOM OF MODELS', conv.date, '', conv.question, '', `Seated: ${conv.team.map(id => E.SEAT[id].label).join(', ')}`, '');
  for (const st of conv.steps) {
    L.push(rule, st.kind === 'reply' ? `Reply to ${E.SEAT[st.seat].label}` : st.name.toUpperCase());
    if (E.editedKeys(st).length) L.push('(sent with edited instructions)');
    if (st.kind === 'room') L.push('', 'You, to the whole room:', st.text);
    if (st.kind === 'reply') L.push('', `You, to ${E.SEAT[st.seat].short} alone:`, st.text);
    if (st.userNote) L.push('', 'Your note for this step:', st.userNote);
    for (const t of st.turns) {
      const who = st.kind === 'synth' ? `Synthesis by ${E.SEAT[t.seat].label}` : E.SEAT[t.seat].label;
      L.push('', `— ${who}${t.model !== E.SEAT[t.seat].model ? ` (${t.model})` : ''}:`);
      L.push(t.ok ? t.text.trim() : `[did not finish — ${(t.meta && t.meta.error) || 'no answer'}]`);
    }
    L.push('');
  }
  const { tot } = E.ledger(conv);
  L.push(rule, `${tot.turns} answers, ${tot.tokens} tokens, $${tot.cost.toFixed(2)} billed by OpenRouter.`);
  return L.join('\n') + '\n';
}

const slugOf = q => String(q).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 48) || 'conversation';

/** The files for one conversation, in a folder of its own. */
function conversationFiles(conv, E, css, dir) {
  const clean = JSON.parse(JSON.stringify(conv));
  delete clean.private;
  return [
    { name: `${dir}/transcript.html`, text: E.transcriptHtml(conv, css) },
    { name: `${dir}/transcript.txt`, text: transcriptText(conv, E) },
    { name: `${dir}/conversation.json`, text: JSON.stringify({ what: 'Room of Models conversation', format: E.FORMAT, conversation: clean }, null, 1) },
  ];
}

/** One conversation, or the whole history with the saved settings, as zip bytes.
 *  The OpenRouter key is never in it. */
function exportZip(convs, E, css, settings) {
  const files = [];
  const used = new Set();
  for (const c of convs) {
    const day = /^\d{4}-\d{2}-\d{2}/.test(c.created || '') ? c.created.slice(0, 10) + '-' : '';
    let dir = day + slugOf(c.question);
    while (used.has(dir)) dir += '-2';
    used.add(dir);
    files.push(...conversationFiles(c, E, css, dir));
  }
  if (settings) {
    files.push({ name: 'settings.json', text: JSON.stringify({ what: 'Room of Models settings', format: E.FORMAT, settings }, null, 1) });
  }
  files.push({ name: 'README.txt', text:
    'Room of Models export.\n\nEach folder is one conversation: transcript.html opens in any browser and runs no ' +
    'script; transcript.txt is the same as plain text; conversation.json is what Import reads.\n' +
    'To bring these into another browser, open Room of Models there and choose Import in the history panel.\n' });
  return makeZip(files);
}

/** Read an exported zip. Only the data files are read; the rest is ignored. */
const IMPORT_TOTAL = 1024 * 1024 * 1024;   // all data files together
const IMPORT_COUNT = 20000;

async function importZip(bytes, E) {
  const entries = readZip(bytes);
  const out = { conversations: [], refused: 0, settings: null };
  let total = 0, count = 0;
  for (const [name, read] of Object.entries(entries)) {
    if (/(^|\/)conversation\.json$/.test(name)) {
      if (++count > IMPORT_COUNT) throw new Error('This file holds more conversations than one import can take.');
      let parsed = null, text;
      try {
        text = await read();
        total += text.length;
        if (total > IMPORT_TOTAL) throw new Error('This file is too large to import in one go.');
        parsed = JSON.parse(text);
      } catch (e) { if (/too large|damaged/.test(e.message)) { out.refused++; if (/too large/.test(e.message)) throw e; continue; } out.refused++; continue; }
      const conv = parsed && sanitizeConversation(parsed.conversation, E);
      if (conv) out.conversations.push(conv); else out.refused++;
    } else if (name === 'settings.json') {
      try {
        const s = JSON.parse(await read()).settings || {};
        const settings = {};
        if (s.instructions && typeof s.instructions === 'object') {
          settings.instructions = {};
          for (const [k, v] of Object.entries(s.instructions)) {
            if (Object.hasOwn(E.BUILTIN, k) && typeof v === 'string' && !tooLong(v) && placeholderRepeats(v) <= 3) settings.instructions[k] = v;
          }
        }
        if (typeof s.synthesizer === 'string' && Object.hasOwn(E.SEAT, s.synthesizer)) settings.synthesizer = s.synthesizer;
        out.settings = settings;
      } catch (_) { /* a damaged settings file is skipped; conversations still import */ }
    }
  }
  return out;
}

const History = {
  HISTORY_DB, idbBackend, memoryBackend, makeStore, titleFor, sanitizeConversation,
  crc32, makeZip, readZip, transcriptText, exportZip, importZip, slugOf,
};
if (typeof module === 'object' && module.exports) module.exports = History;
