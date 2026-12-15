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
    /** Save a conversation as it is now. Returns the stored revision. */
    async write(conv) {
      const prev = await backend.get('conversations', conv.id);
      conv.rev = Math.max(conv.rev || 0, prev ? prev.rev || 0 : 0) + 1;
      conv.updated = new Date().toISOString();
      await backend.put('conversations', JSON.parse(JSON.stringify(conv)));
      return conv.rev;
    },
    async remove(id) {
      const prev = await backend.get('conversations', id);
      await backend.put('conversations', { id, deleted: true, rev: (prev ? prev.rev || 0 : 0) + 1, updated: new Date().toISOString() });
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
const str = (v, max = 400000) => (typeof v === 'string' ? v.slice(0, max) : '');
const num0 = v => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const idOk = (v, prefix) => typeof v === 'string' && new RegExp(`^${prefix}\\d{1,7}$`).test(v);

function sanitizeMeta(m) {
  if (!m || typeof m !== 'object') return null;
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
  return out;
}

function sanitizeConversation(raw, E) {
  if (!raw || typeof raw !== 'object' || raw.format !== E.FORMAT) return null;
  if (typeof raw.id !== 'string' || !/^c[a-z0-9]{4,40}$/.test(raw.id)) return null;
  const team = Array.isArray(raw.team) ? E.SEATS.map(s => s.id).filter(id => raw.team.includes(id)) : [];
  if (!team.length || typeof raw.question !== 'string' || !raw.question.trim()) return null;
  const conv = {
    format: E.FORMAT, id: raw.id, created: str(raw.created, 40), question: str(raw.question, 20000),
    date: str(raw.date, 80), mode: raw.mode === 'directed' ? 'directed' : 'converse', team,
    models: {}, steps: [], seq: 0, title: str(raw.title, 200) || titleFor(raw.question),
    rev: num0(raw.rev) || 0, updated: str(raw.updated, 40),
  };
  for (const id of team) conv.models[id] = str(raw.models && raw.models[id], 200) || E.SEAT[id].model;
  const ids = new Set();
  let seq = 0;
  const bump = id => { const n = parseInt(id.slice(1), 10); if (n > seq) seq = n; };
  for (const s of Array.isArray(raw.steps) ? raw.steps : []) {
    if (!s || !STEP_KINDS.includes(s.kind) || !idOk(s.id, 's') || ids.has(s.id)) return null;
    ids.add(s.id); bump(s.id);
    const step = {
      id: s.id, kind: s.kind, name: str(s.name, 200) || E.STEP_NAMES[s.kind], note: str(s.note, 2000),
      text: str(s.text, 20000), seat: E.SEAT[s.seat] ? s.seat : null,
      parent: idOk(s.parent, 't') ? s.parent : null,
      instruction: ['critique', 'reconsider', 'exchange'].includes(s.instruction) ? s.instruction : null,
      userNote: str(s.userNote, 20000), started: str(s.started, 40), turns: [],
      done: true,
    };
    if ((s.kind === 'reply' || s.kind === 'synth') && !step.seat) return null;
    if (s.stopped === true) step.stopped = true;
    if (s.sent && typeof s.sent === 'object') {
      step.sent = {};
      for (const [k, v] of Object.entries(s.sent)) if (k in E.BUILTIN && typeof v === 'string') step.sent[k] = v.slice(0, 40000);
    }
    let interrupted = false;
    for (const t of Array.isArray(s.turns) ? s.turns : []) {
      if (!t || !idOk(t.id, 't') || ids.has(t.id) || !E.SEAT[t.seat]) return null;
      ids.add(t.id); bump(t.id);
      const f = t.frame || {};
      if (typeof f.prompt !== 'string' || !(f.prompt in E.BUILTIN) || !Array.isArray(f.shown)) return null;
      const turn = {
        id: t.id, seat: t.seat, model: str(t.model, 200) || E.SEAT[t.seat].model,
        frame: {
          prompt: f.prompt,
          shown: f.shown.filter(x => idOk(x, 's') || idOk(x, 't')).slice(0, 5000),
          restated: RESTATES.includes(f.restated) ? f.restated : false,
        },
        text: str(t.text), ok: t.ok === true, meta: sanitizeMeta(t.meta),
      };
      // A turn still in flight when the tab closed never finished: it is a failure (A7).
      if (t.pending === true || !turn.meta) {
        turn.ok = false;
        turn.meta = turn.meta || { model: turn.model, ok: false, usage: null, finish: null, provider: null, citations: [], latency: null };
        turn.meta.ok = false;
        turn.meta.error = 'interrupted — the page closed before this answer finished';
        interrupted = true;
      }
      if (turn.ok && !turn.text.trim()) turn.ok = false;
      if (Array.isArray(t.attempts)) {
        turn.attempts = t.attempts.slice(0, 20).map(x => ({ meta: sanitizeMeta(x && x.meta) })).filter(x => x.meta);
      }
      step.turns.push(turn);
    }
    if (interrupted) step.stopped = true;
    conv.steps.push(step);
  }
  // Every reference must point at something in this conversation.
  const turnIds = new Set(conv.steps.flatMap(s => s.turns.map(t => t.id)));
  for (const s of conv.steps) {
    if (s.kind === 'reply' && !turnIds.has(s.parent)) return null;
    for (const t of s.turns) t.frame.shown = t.frame.shown.filter(x => ids.has(x));
  }
  conv.seq = Math.max(seq, num0(raw.seq) || 0);
  return conv;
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

const ZIP_LIMIT = 64 * 1024 * 1024;   // refuse anything that unpacks larger: history is text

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
      if (method === 0) return dec.decode(raw);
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
      return dec.decode(await new Blob(parts).arrayBuffer());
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
    let dir = `${(c.created || '').slice(0, 10)}-${slugOf(c.question)}`.replace(/^-/, '');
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
async function importZip(bytes, E) {
  const entries = readZip(bytes);
  const out = { conversations: [], refused: 0, settings: null };
  for (const [name, read] of Object.entries(entries)) {
    if (/(^|\/)conversation\.json$/.test(name)) {
      let parsed = null;
      try { parsed = JSON.parse(await read()); } catch (_) { out.refused++; continue; }
      const conv = parsed && sanitizeConversation(parsed.conversation, E);
      if (conv) out.conversations.push(conv); else out.refused++;
    } else if (name === 'settings.json') {
      try {
        const s = JSON.parse(await read()).settings || {};
        const settings = {};
        if (s.instructions && typeof s.instructions === 'object') {
          settings.instructions = {};
          for (const [k, v] of Object.entries(s.instructions)) if (k in E.BUILTIN && typeof v === 'string') settings.instructions[k] = v.slice(0, 40000);
        }
        if (E.SEAT[s.synthesizer]) settings.synthesizer = s.synthesizer;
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
