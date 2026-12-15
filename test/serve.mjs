/* A local server for site/ that behaves like the Azure Static Web App in the ways that
 * matter for testing: it sends the response headers from staticwebapp.config.json, the
 * Content-Security-Policy included, and falls back to /index.html for unknown routes.
 * A page that breaks the policy breaks here too, which a plain static server would hide.
 *   node test/serve.mjs [port]
 */
import http from 'http';
import { readFileSync, existsSync, statSync } from 'fs';
import { join, extname, normalize } from 'path';
import { fileURLToPath } from 'url';

const root = fileURLToPath(new URL('../site/', import.meta.url));
const cfg = JSON.parse(readFileSync(join(root, 'staticwebapp.config.json'), 'utf8'));
const port = Number(process.argv[2] || 8765);
const types = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css',
  '.svg': 'image/svg+xml', '.json': 'application/json', '.png': 'image/png',
  '.webmanifest': 'application/manifest+json', '.ico': 'image/x-icon',
};
const excluded = /\.(js|css|json|svg|png|ico|webmanifest|map)$/;

http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  let rel = normalize(decodeURIComponent(url.pathname)).replace(/^(\.\.[/\\])+/, '');
  let file = join(root, rel);
  if (!file.startsWith(root)) { res.writeHead(403); return res.end(); }
  if (existsSync(file) && statSync(file).isDirectory()) file = join(file, 'index.html');
  if (!existsSync(file)) {
    if (excluded.test(rel)) { res.writeHead(404); return res.end('not found'); }
    file = join(root, cfg.navigationFallback.rewrite);
  }
  const headers = { ...cfg.globalHeaders, 'Content-Type': types[extname(file)] || 'application/octet-stream' };
  delete headers['Strict-Transport-Security'];      // meaningless on http://localhost
  res.writeHead(200, headers);
  res.end(readFileSync(file));
}).listen(port, () => console.log(`site/ on http://localhost:${port} with the production headers`));
