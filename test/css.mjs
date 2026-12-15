/* Every stylesheet the pages load must have balanced braces: one stray "}" makes a browser
 * drop the rule after it, silently (it happened once, in site/v2/v2.css).
 *   node test/css.mjs
 */
import { readFileSync } from 'fs';
let bad = 0;
for (const f of ['../site/styles.css', '../site/v2/v2.css']) {
  const s = readFileSync(new URL(f, import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  let d = 0, worst = 0;
  for (const ch of s) { if (ch === '{') d++; else if (ch === '}') { d--; worst = Math.min(worst, d); } }
  const ok = d === 0 && worst === 0;
  if (!ok) bad++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${f.replace('../', '')} braces ${ok ? 'balance' : `end at depth ${d}, lowest ${worst}`}`);
}
console.log(bad ? `\n${bad} FAILED` : '\nEvery stylesheet balances.');
process.exit(bad ? 1 : 0);
