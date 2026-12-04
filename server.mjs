import { createServer } from 'node:http';
import { readFile, realpath, lstat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { AttemptOutput } from '@openworkerai/harness-sdk';
import { snapshot, planFlatten, VirtualFolder } from './src/plan.mjs';
import { applyPlan } from './src/apply.mjs';
import { startAgent, previews } from './src/agent.mjs';

try { process.loadEnvFile('.env'); } catch { /* .env is optional if vars are already set */ }
const PORT = Number(process.env.PORT ?? 3000);
const MODEL_ID = process.env.MODEL_ID;
if (!MODEL_ID || !process.env.ANTHROPIC_API_KEY) {
  console.error('Set MODEL_ID and ANTHROPIC_API_KEY in .env (see .env.example)');
  process.exit(1);
}

let harness, agent;
try {
  ({ harness, agent } = await startAgent({ stateDir: resolve('.state'), modelId: MODEL_ID }));
} catch (error) {
  console.error(`Harness failed to start: ${error.message}`);
  console.error('If you changed a tool or the agent definition, bump NAMESPACE or the agent name in src/agent.mjs.');
  process.exit(1);
}
const plans = new Map(); // planId -> { root, before, ops }
let busy = false;
const ALLOWED_ORIGINS = new Set([`http://127.0.0.1:${PORT}`, `http://localhost:${PORT}`]);

// "Downloads/" and "~/Downloads" resolve under the home folder.
async function resolveFolder(input) {
  const text = String(input ?? '').trim() || 'Downloads/';
  const expanded = text.startsWith('~') ? join(homedir(), text.slice(1)) : text;
  const path = isAbsolute(expanded) ? expanded : join(homedir(), expanded);
  const root = await realpath(path);
  if (!(await lstat(root)).isDirectory()) throw Error('Not a folder');
  if (root === '/' || root === (await realpath(homedir()))) throw Error('Pick a specific folder, not / or your home folder');
  return root;
}

const readBody = async req => {
  let body = '';
  for await (const chunk of req) { body += chunk; if (body.length > 10000) throw Error('Body too large'); }
  return JSON.parse(body || '{}');
};
const sendJson = (res, status, data) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(data));
};

// Approvals waiting on the person: id -> resolve(boolean).
const waiting = new Map();
function askPerson(emit, request) {
  const id = randomUUID();
  emit({ type: 'approval', id, ...request });
  return new Promise(resolve => waiting.set(id, resolve));
}
function denyAllWaiting() { for (const resolve of waiting.values()) resolve(false); waiting.clear(); }

async function preview(req, res) {
  const { directory } = await readBody(req);
  res.writeHead(200, { 'content-type': 'application/x-ndjson', 'cache-control': 'no-store' });
  const emit = data => res.write(JSON.stringify(data) + '\n');
  let session;
  res.on('close', () => {
    if (res.writableEnded) return;
    denyAllWaiting(); // closing the page is never an approval
    session?.cancel().catch(() => {});
  });
  try {
    const root = await resolveFolder(directory);
    const before = await snapshot(root);
    if (before.unsupported.length)
      throw Error(`Found symlinks or special files, stopping: ${before.unsupported.slice(0, 10).join(', ')}`);
    const { ops, state } = planFlatten(before);
    emit({ type: 'before', root, items: before.items.map(i => i.path), dirs: before.dirs, flatten: ops });

    const folder = new VirtualFolder(root, state, ops);
    emit({ type: 'scanning' });
    const scan = await folder.scan();
    emit({ type: 'scanned', ...scan });

    session = await agent.newSession({ workspace: root, scratch: false });
    previews.set(session.id, { folder, emit });

    const output = new AttemptOutput();
    let stream = (await session.send('Organize the files in this folder.')).events();
    let result;
    while (true) {
      for await (const item of stream) {
        output.apply(item);
        const s = item.summary;
        if (s?.type === 'tool_started') emit({ type: 'tool_started', callId: s.callId, tool: s.qualifiedName ?? s.tool, args: s.arguments ?? null });
        if (s?.type === 'tool_finished') emit({ type: 'tool_finished', callId: s.callId });
        if (s?.type === 'assistant_delta' || s?.type === 'message') emit({ type: 'text', text: output.text });
      }
      result = await stream.result();
      if (result.status !== 'interrupted') break;
      if (!result.interruptions.length) throw Error('Agent paused without saying why');
      for (const pending of result.interruptions) {
        // Only approval pauses are expected; questions are disabled.
        if (pending.kind !== 'approval') throw Error(`Agent paused for an unsupported reason: ${pending.kind}`);
        const path = pending.arguments?.path;
        const info = typeof path === 'string' ? folder.files.get(path) : undefined;
        const allowed = await askPerson(emit, {
          source: 'agent', tool: pending.qualified_name ?? pending.tool, arguments: pending.arguments,
          files: [{ path: String(path), reason: info?.confidential ? `API key: ${info.confidential.join(', ')}` : 'not flagged by the scan' }],
        });
        emit({ type: 'approval_answered', allowed });
        if (!allowed && typeof path === 'string') folder.declined.add(path); // don't ask again for this file
        await session.respond(pending, { decision: allowed ? 'once' : 'deny' });
      }
      // Continue the same run from where it paused.
      stream = await session.resumeStreamed(stream.checkpoint());
    }
    if (result.status !== 'completed') {
      const p = result.providerError;
      const detail = p ? ` (model provider: ${p.category}${p.httpStatus ? `, HTTP ${p.httpStatus}` : ''})`
        : result.failure ? ` (${result.failure})` : '';
      throw Error(`Agent run ended: ${result.status}${detail}. Nothing was changed.`);
    }
    emit({ type: 'text', text: result.finalOutput ?? output.text });

    // Protected files, and flagged files the agent did not move, are proposed
    // to the person in one approval. Denied ones fall through to Other.
    const pending = folder.pendingConfidential();
    if (pending.length) {
      const allowed = await askPerson(emit, { source: 'app', files: pending });
      emit({ type: 'approval_answered', allowed });
      if (allowed) for (const { path } of pending) folder.toConfidential(path, 'confidential');
    }

    const leftovers = folder.sweepLeftovers();
    const planId = randomUUID();
    plans.clear(); // only the latest preview can be applied
    plans.set(planId, { root, before, ops: [...ops] });
    emit({ type: 'after', planId, tree: folder.tree(), ops, leftovers });
  } catch (error) {
    emit({ type: 'error', message: error.message });
  } finally {
    denyAllWaiting();
    if (session) previews.delete(session.id);
    res.end();
  }
}

async function answer(req, res) {
  const { id, allowed } = await readBody(req);
  const resolve = waiting.get(id);
  if (!resolve) return sendJson(res, 404, { error: 'No approval is waiting with that id' });
  waiting.delete(id);
  resolve(allowed === true);
  sendJson(res, 200, { ok: true });
}

async function apply(req, res) {
  const { planId } = await readBody(req);
  const plan = plans.get(planId);
  if (!plan) return sendJson(res, 404, { error: 'No matching preview. Run the preview again.' });
  plans.delete(planId); // a plan can be applied once
  try {
    sendJson(res, 200, await applyPlan(plan.root, plan.before, plan.ops));
  } catch (error) {
    sendJson(res, 409, { error: error.message });
  }
}

const server = createServer(async (req, res) => {
  try {
    if (req.method === 'GET' && req.url === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(await readFile(new URL('./public/index.html', import.meta.url)));
    }
    if (req.method === 'POST' && ['/api/preview', '/api/apply', '/api/approval'].includes(req.url)) {
      // Block other websites from calling this local API.
      const origin = req.headers.origin;
      if ((origin && !ALLOWED_ORIGINS.has(origin)) || req.headers['content-type'] !== 'application/json')
        return sendJson(res, 403, { error: 'Forbidden' });
      // Approvals arrive while a preview is running, so they skip the busy lock.
      if (req.url === '/api/approval') return await answer(req, res);
      if (busy) return sendJson(res, 409, { error: 'Another preview or apply is running' });
      busy = true;
      try { return await (req.url === '/api/preview' ? preview(req, res) : apply(req, res)); }
      finally { busy = false; }
    }
    sendJson(res, 404, { error: 'Not found' });
  } catch (error) {
    if (!res.headersSent) sendJson(res, 400, { error: error.message });
    else res.end();
  }
});

// Localhost only: this server moves files on this machine.
server.listen(PORT, '127.0.0.1', () => console.log(`File organizer on http://127.0.0.1:${PORT}`));
const stop = async () => { server.close(); await harness.shutdown(); process.exit(0); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
