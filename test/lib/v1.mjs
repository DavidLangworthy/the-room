/* Runs the shipped v1 page (site/app.js) in node, with a do-nothing DOM and a stubbed
 * fetch, so that what it sends can be recorded. The page's own code runs unmodified:
 * this file only supplies the browser objects it reaches for. */
import { readFileSync } from 'fs';

export const FIXED_DATE = 'Tuesday 15 December 2026';

function fakeEl() {
  return {
    textContent: '', innerHTML: '', value: '', hidden: false, disabled: false, checked: false,
    style: {}, dataset: {}, returnValue: '',
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    appendChild(c) { return c; }, querySelector() { return fakeEl(); }, querySelectorAll() { return []; },
    addEventListener() {}, setAttribute() {}, getAttribute() { return null; },
    focus() {}, scrollIntoView() {}, showModal() {}, close() {}, remove() {}, click() {},
  };
}

export function loadV1(fetch) {
  const src = readFileSync(new URL('../../site/app.js', import.meta.url), 'utf8');
  const els = {};
  const document = {
    getElementById: id => els[id] || (els[id] = fakeEl()),
    createElement: () => fakeEl(),
    querySelector: () => fakeEl(),
    querySelectorAll: () => [],
    addEventListener() {},
    styleSheets: [],
    body: fakeEl(),
  };
  const window = { scrollTo() {} };
  const localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
  const location = { origin: 'http://test', pathname: '/' };
  const navigator = { userAgent: 'node' };
  const realDate = Date.prototype.toLocaleDateString;
  Date.prototype.toLocaleDateString = function () { return FIXED_DATE; };
  const mod = new Function('document', 'window', 'localStorage', 'location', 'navigator',
    'addEventListener', 'fetch',
    src + '\nreturn { state, run, SEATS, PROMPTS, systemBlind, systemRoom, synthPrompt };')(document, window, localStorage, location, navigator,
    () => {}, fetch);
  mod.restoreDate = () => { Date.prototype.toLocaleDateString = realDate; };
  mod.el = id => document.getElementById(id);
  return mod;
}

/** A complete v1 Deliberate run of `question`, every seat seated. */
export async function runV1Deliberate(stub, question) {
  const v1 = loadV1(stub.fetch);
  try {
    v1.state.key = 'sk-test';
    v1.state.mode = 'deliberate';
    v1.el('question').value = question;
    await v1.run();
  } finally {
    v1.restoreDate();
  }
  return v1;
}
