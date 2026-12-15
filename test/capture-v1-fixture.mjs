/* Records every request the shipped v1 Deliberate run sends, for a five-seat run in
 * which every call succeeds, and writes it to test/fixtures/deliberate-v1.json.
 * Directed in v2 must send exactly these requests. Re-run only on purpose:
 *   node test/capture-v1-fixture.mjs
 */
import { writeFileSync } from 'fs';
import { makeStub } from './lib/stub.mjs';
import { runV1Deliberate, FIXED_DATE } from './lib/v1.mjs';

export const QUESTION = 'Should a small city replace its bus fleet with electric buses now, or wait five years?';

const stub = makeStub();
await runV1Deliberate(stub, QUESTION);
const fixture = {
  what: 'Every request body v1 sent for an all-success five-seat Deliberate run, in order.',
  question: QUESTION,
  date: FIXED_DATE,
  requests: stub.calls.map(c => ({ url: c.url, auth: c.auth, body: c.body })),
};
writeFileSync(new URL('./fixtures/deliberate-v1.json', import.meta.url), JSON.stringify(fixture, null, 2) + '\n');
console.log(`captured ${fixture.requests.length} requests`);
