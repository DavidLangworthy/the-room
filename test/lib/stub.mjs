/* A stand-in for OpenRouter. It answers chat-completion requests the way the real
 * endpoint streams them (server-sent events), so the shipped transport code runs
 * unchanged. Nothing here touches the network.
 *
 * script(call) decides each answer. `call` is { n, model, body, perModel }, where n
 * counts every request and perModel counts requests to that model. It returns one of:
 *   { text }                       a whole answer
 *   { text, finish: 'length' }     an answer cut off at the token ceiling
 *   { status: 502 }                an HTTP failure before any text
 *   { hang: true }                 never answers until the request is aborted
 */
export function makeStub(script = defaultScript) {
  const calls = [];
  const perModel = {};
  async function fetch(url, opts = {}) {
    const body = JSON.parse(opts.body);
    const model = body.model;
    perModel[model] = (perModel[model] || 0) + 1;
    const call = { n: calls.length + 1, model, body, perModel: perModel[model], url,
                   auth: (opts.headers || {}).Authorization };
    calls.push(call);
    const plan = script(call) || {};
    if (plan.partial) {
      // Stream the first words, then hang until the request is aborted.
      const enc = new TextEncoder();
      const stream = new ReadableStream({
        start(ctl) {
          ctl.enqueue(enc.encode(`data: ${JSON.stringify({ model, choices: [{ delta: { content: plan.partial } }] })}\n\n`));
          const fail = () => { const e = new Error('The operation was aborted.'); e.name = 'AbortError'; ctl.error(e); };
          if (opts.signal) opts.signal.addEventListener('abort', fail);
        },
      });
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
    if (plan.hang) {
      return new Promise((_, reject) => {
        const fail = () => { const e = new Error('The operation was aborted.'); e.name = 'AbortError'; reject(e); };
        if (opts.signal && opts.signal.aborted) fail();
        else if (opts.signal) opts.signal.addEventListener('abort', fail);
      });
    }
    if (plan.status && plan.status !== 200) {
      const error = plan.codeOnly ? { code: plan.status } : { message: `stub failure ${plan.status}`, code: plan.status };
      return new Response(JSON.stringify({ error }),
        { status: plan.status, headers: { 'content-type': 'application/json' } });
    }
    const text = plan.text ?? `Answer from ${model}, call ${call.perModel}.`;
    const pieces = text.length > 12 ? [text.slice(0, 7), text.slice(7)] : [text];
    const frames = pieces.map(p => ({ model, provider: 'Stub',
      choices: [{ delta: { content: p } }] }));
    frames.push({ model, choices: [{ delta: {}, finish_reason: plan.finish || 'stop' }] });
    frames.push({ usage: plan.usage || { prompt_tokens: 1000, completion_tokens: 200, total_tokens: 1200, cost: 0.01 } });
    const sse = frames.map(f => `data: ${JSON.stringify(f)}\n\n`).join('') + ': keepalive\n\ndata: [DONE]\n\n';
    return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  }
  return { fetch, calls };
}

/** Every answer succeeds, and every answer is different. The trailing newline is on
 *  purpose: the room trims answers when it quotes them but keeps them whole in memory. */
export function defaultScript(call) {
  const who = call.model.split('/')[1];
  return { text: `${who} speaking, call ${call.perModel}.\n\nA second paragraph from ${who}.\n` };
}
