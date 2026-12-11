import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, chmod, lstat, open, rename, unlink } from 'node:fs/promises';
import { resolve, join } from 'node:path';

const PREFIX = '/__local-ai/v1/responses';
const MODELS_PATH = '/__local-ai/v1/models';
const MODELS_URL = 'https://api.openai.com/v1/models';
const MODEL_ID = /^[a-z0-9][a-z0-9._-]{0,127}$/;
const SPECIALIZED_MODEL = /(?:^|[-_.])(audio|realtime|embedding|embeddings|image|whisper|tts|transcribe|moderation|sora)(?:$|[-_.])/;
const EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const CATALOG_TTL_MS = 5 * 60_000;
const ID = /^resp_local_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PENDING = new Set(['queued', 'in_progress']);
const STATUSES = new Set([...PENDING, 'completed', 'failed', 'incomplete', 'cancelled']);
const OUTPUT_LIMIT = 100_000;
const SAFE_CODES = new Set([
  'subscription_sharing_usage_limit_exceeded', 'subscription_sharing_usage_unavailable',
  'subscription_sharing_unsupported_capability', 'subscription_sharing_route_not_supported',
  'subscription_sharing_invalid_user', 'subscription_sharing_user_unavailable',
  'chatpass_v2_scope_not_authorized', 'chatpass_v2_invalid_authorization_context',
  'subscription_sharing_not_eligible', 'subscription_sharing_user_not_eligible', 'rate_limit_exceeded', 'model_not_found',
  'model_access_denied', 'permission_denied', 'server_error', 'context_length_exceeded',
  'LOCAL_AUTH_REQUIRED', 'LOCAL_PROCESS_RESTARTED', 'LOCAL_PROCESS_STOPPED',
  'LOCAL_RESPONSE_INTERRUPTED', 'LOCAL_RESPONSE_INCOMPLETE', 'LOCAL_RESPONSE_INVALID',
  'LOCAL_OUTPUT_TOO_LARGE', 'LOCAL_TIMEOUT', 'LOCAL_CANCELLED', 'LOCAL_PROVIDER_ERROR',
  'LOCAL_MODEL_NOT_AVAILABLE', 'LOCAL_MODELS_UNAVAILABLE',
]);

class BridgeError extends Error {
  constructor(status, code) { super(code); this.status = status; this.code = code; }
}
const safeCode = code => SAFE_CODES.has(code) ? code : 'LOCAL_PROVIDER_ERROR';
const errorBody = code => ({ code, message: '로컬 모델 요청을 처리하지 못했습니다. 연결 상태를 확인해 주세요.' });
const tokenCount = value => Number.isSafeInteger(value) && value >= 0 ? value : 0;
const output = text => text ? [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }] : [];
const outputText = value => Array.isArray(value) ? value.filter(item => item?.type === 'message' && item.role === 'assistant')
  .flatMap(item => Array.isArray(item.content) ? item.content : []).filter(item => item?.type === 'output_text' && typeof item.text === 'string').map(item => item.text).join('\n') : null;

function send(res, status, value) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(value));
}

function readJSON(req) {
  if (!req.headers['content-type']?.includes('application/json')) throw new BridgeError(415, 'LOCAL_JSON_REQUIRED');
  return new Promise((accept, reject) => {
    const chunks = []; let size = 0;
    const cleanup = () => { req.off('data', data); req.off('end', end); req.off('error', failed); req.off('aborted', failed); };
    const fail = code => { cleanup(); req.resume(); reject(new BridgeError(400, code)); };
    const failed = () => fail('LOCAL_REQUEST_INTERRUPTED');
    const data = chunk => {
      size += chunk.length;
      if (size > 600_000) { cleanup(); req.resume(); reject(new BridgeError(413, 'LOCAL_INPUT_TOO_LARGE')); }
      else chunks.push(chunk);
    };
    const end = () => {
      cleanup();
      try { accept(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(new BridgeError(400, 'LOCAL_INVALID_JSON')); }
    };
    req.on('data', data); req.once('end', end); req.once('error', failed); req.once('aborted', failed);
  });
}

function validateInference(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || typeof raw.model !== 'string' || !MODEL_ID.test(raw.model) || !Array.isArray(raw.input)
    || (raw.instructions !== undefined && typeof raw.instructions !== 'string')
    || ['reasoning', 'text'].some(key => raw[key] !== undefined && (!raw[key] || typeof raw[key] !== 'object' || Array.isArray(raw[key])))
    || raw.input.some(item => item?.role === 'system')) throw new BridgeError(400, 'LOCAL_INVALID_REQUEST');
  return raw;
}

function inferenceRequest(raw, model) {
  const requested = raw.reasoning?.effort;
  const supported = model.reasoningEfforts;
  const effort = supported.includes(requested) ? requested
    : supported.includes('medium') ? 'medium' : supported[0];
  // SIWC HTTP inference permits streaming, stateless requests only.
  // max_output_tokens is explicitly unsupported by the SIWC HTTP contract.
  return {
    model: model.id, store: false, stream: true, input: raw.input,
    ...(raw.instructions === undefined ? {} : { instructions: raw.instructions }),
    ...(raw.reasoning === undefined || !effort ? {} : { reasoning: { effort } }),
    ...(raw.text === undefined ? {} : { text: raw.text }),
  };
}

function sanitizeCatalog(raw) {
  if (!raw || !Array.isArray(raw.models) || raw.models.length > 1_000) throw new Error('Invalid model catalog');
  const seen = new Set();
  return raw.models.flatMap(model => {
    if (!model || typeof model !== 'object' || model.visibility !== 'list'
      || typeof model.slug !== 'string' || !MODEL_ID.test(model.slug) || seen.has(model.slug)
      || SPECIALIZED_MODEL.test(model.slug) || model.slug.startsWith('dall-e')
      || model.supported_in_api === false || model.supports_structured_outputs === false || model.supports_json_schema === false
      || ['input_modalities', 'output_modalities'].some(key => model[key] !== undefined && (!Array.isArray(model[key]) || !model[key].includes('text')))) return [];
    seen.add(model.slug);
    const name = typeof model.display_name === 'string' && model.display_name.trim()
      ? model.display_name.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 120).trim() : model.slug;
    const reasoningEfforts = Array.isArray(model.supported_reasoning_levels)
      ? [...new Set(model.supported_reasoning_levels.map(level => typeof level === 'string' ? level : level?.effort).filter(effort => EFFORTS.includes(effort)))] : [];
    return [{ id: model.slug, name: name || model.slug, reasoningEfforts }];
  });
}

async function readCatalog(response) {
  if (!response.body) throw new Error('Empty model catalog');
  const reader = response.body.getReader();
  const chunks = []; let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 2_000_000) throw new Error('Oversized model catalog');
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}

async function* events(body, signal) {
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let buffer = '', data = [], event = '';
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    while (!signal.aborted) {
      const chunk = await reader.read();
      buffer += chunk.done ? decoder.decode() : decoder.decode(chunk.value, { stream: true });
      if (buffer.length > 1_000_000) throw new BridgeError(502, 'LOCAL_RESPONSE_INVALID');
      let index;
      while ((index = buffer.search(/[\r\n]/)) >= 0) {
        if (!chunk.done && buffer[index] === '\r' && index === buffer.length - 1) break;
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + (buffer[index] === '\r' && buffer[index + 1] === '\n' ? 2 : 1));
        if (!line) {
          if (data.length) yield { event, data: data.join('\n') };
          data = []; event = '';
        } else if (!line.startsWith(':')) {
          const colon = line.indexOf(':');
          const field = colon < 0 ? line : line.slice(0, colon);
          const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '');
          if (field === 'data') data.push(value);
          else if (field === 'event') event = value;
          if (data.reduce((length, part) => length + part.length, 0) > 1_000_000) throw new BridgeError(502, 'LOCAL_RESPONSE_INVALID');
        }
      }
      if (chunk.done) break;
    }
  } finally {
    signal.removeEventListener('abort', cancel);
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export async function createPlanBridge({ auth, secret, directory, fetchImpl = fetch }) {
  if (!auth || typeof auth.accessToken !== 'function' || typeof secret !== 'string' || secret.length < 16 || typeof directory !== 'string') {
    throw new Error('Invalid local bridge configuration');
  }
  const root = resolve(directory);
  await mkdir(root, { recursive: true, mode: 0o700 });
  const info = await lstat(root);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Unsafe local bridge directory');
  await chmod(root, 0o700);
  const expected = Buffer.from(`Bearer ${secret}`);
  const jobs = new Map(), loads = new Map(), tasks = new Set();
  let active = 0, closed = false, generation = 0, cancelling = null;
  let catalogCache = null, catalogLoad = null;

  async function accessToken() {
    let token;
    try { token = await auth.accessToken(); } catch { throw new BridgeError(401, 'LOCAL_AUTH_REQUIRED'); }
    if (typeof token !== 'string' || !token.trim()) throw new BridgeError(401, 'LOCAL_AUTH_REQUIRED');
    return token;
  }

  async function modelCatalog(token, acceptedGeneration) {
    const key = createHash('sha256').update(token).digest('hex');
    if (catalogCache?.key === key && catalogCache.expires > Date.now()) return catalogCache.value;
    if (catalogLoad?.key === key && catalogLoad.generation === acceptedGeneration) return catalogLoad.promise;
    const controller = new AbortController();
    const load = { key, generation: acceptedGeneration, controller, promise: null };
    load.promise = (async () => {
      let value, available = true;
      try {
        const response = await fetchImpl(MODELS_URL, {
          method: 'GET', redirect: 'error', signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]),
          headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
        });
        if (response.status === 401) { await response.body?.cancel(); throw new BridgeError(401, 'LOCAL_AUTH_REQUIRED'); }
        if (!response.ok) { await response.body?.cancel(); throw new Error('Model catalog unavailable'); }
        value = { connected: true, models: sanitizeCatalog(await readCatalog(response)) };
      } catch (error) {
        if (closed || acceptedGeneration !== generation || controller.signal.aborted) throw new BridgeError(409, 'LOCAL_CANCELLED');
        if (error instanceof BridgeError && error.code === 'LOCAL_AUTH_REQUIRED') {
          catalogCache = null;
          throw error;
        }
        available = false;
        value = { connected: true, error: 'LOCAL_MODELS_UNAVAILABLE', models: [
          { id: 'gpt-6-astra', name: 'GPT-6 Astra (목록 조회 실패·기존 모델)', reasoningEfforts: ['low', 'medium', 'high'] },
        ] };
      }
      if (closed || acceptedGeneration !== generation) throw new BridgeError(409, 'LOCAL_CANCELLED');
      // Retry transient catalog failures sooner, but never invent additional models.
      catalogCache = { key, value, expires: Date.now() + (available ? CATALOG_TTL_MS : 15_000) };
      return value;
    })().finally(() => { if (catalogLoad === load) catalogLoad = null; });
    catalogLoad = load;
    return load.promise;
  }

  const filename = id => {
    if (!ID.test(id)) throw new BridgeError(404, 'LOCAL_RESPONSE_NOT_FOUND');
    return join(root, `${id}.json`);
  };
  const newJob = raw => ({ raw, deleted: false, controller: new AbortController(), writes: Promise.resolve(), listeners: new Set() });

  function publish(job, event, value = {}) {
    for (const listener of job.listeners) listener(event, value);
  }

  function persist(job) {
    const snapshot = JSON.stringify(job.raw);
    const write = job.writes.catch(() => {}).then(async () => {
      if (job.deleted) return;
      const temporary = join(root, `.${job.raw.id}.${randomUUID()}.tmp`);
      try {
        const file = await open(temporary, 'wx', 0o600);
        try { await file.writeFile(snapshot, 'utf8'); await file.sync(); } finally { await file.close(); }
        if (job.deleted) return;
        await rename(temporary, filename(job.raw.id));
      } finally { await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
    });
    job.writes = write;
    return write;
  }

  function finish(job, status, code = null) {
    if (job.deleted || !PENDING.has(job.raw.status)) return job.writes;
    job.raw.status = status;
    job.raw.completed_at = Date.now() / 1_000;
    job.raw.error = code ? errorBody(safeCode(code)) : null;
    if (status !== 'completed') job.controller.abort();
    publish(job, 'complete', { status });
    return persist(job);
  }

  async function getJob(id) {
    if (jobs.has(id)) return jobs.get(id).deleted ? null : jobs.get(id);
    if (loads.has(id)) return loads.get(id);
    const loading = (async () => {
      let file;
      try {
        file = await open(filename(id), constants.O_RDONLY | constants.O_NOFOLLOW);
        if ((await file.stat()).size > 800_000) throw new Error('Oversized saved response');
        const saved = JSON.parse(await file.readFile('utf8'));
        const text = outputText(saved.output);
        if (saved.id !== id || !STATUSES.has(saved.status) || text === null || text.length > OUTPUT_LIMIT) throw new Error('Invalid saved response');
        const job = newJob({
          id, object: 'response', status: saved.status,
          created_at: Number.isFinite(saved.created_at) ? saved.created_at : Date.now() / 1_000,
          completed_at: Number.isFinite(saved.completed_at) ? saved.completed_at : null,
          output: output(text), usage: { input_tokens: tokenCount(saved.usage?.input_tokens), output_tokens: tokenCount(saved.usage?.output_tokens) },
          error: saved.error ? errorBody(safeCode(saved.error.code)) : null,
        });
        jobs.set(id, job);
        if (PENDING.has(job.raw.status)) await finish(job, 'failed', 'LOCAL_PROCESS_RESTARTED');
        return job;
      } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw new BridgeError(500, 'LOCAL_STORAGE_FAILED');
      } finally { await file?.close(); }
    })();
    loads.set(id, loading);
    try { return await loading; } finally { loads.delete(id); }
  }

  function setText(job, text) {
    if (text.length > OUTPUT_LIMIT) throw new BridgeError(502, 'LOCAL_OUTPUT_TOO_LARGE');
    job.raw.output = output(text);
  }

  async function run(job, request, token) {
    const timer = setTimeout(() => { void finish(job, 'failed', 'LOCAL_TIMEOUT').catch(() => {}); }, 10 * 60_000);
    timer.unref();
    try {
      const response = await fetchImpl('https://api.openai.com/v1/responses', {
        method: 'POST', redirect: 'error', signal: job.controller.signal,
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'text/event-stream' },
        body: JSON.stringify(request),
      });
      if (job.deleted || job.controller.signal.aborted) { await response.body?.cancel(); return; }
      if (!response.ok) {
        let code;
        try { code = (await response.json())?.error?.code; } catch { /* Only allowlisted codes leave the process. */ }
        const fallback = response.status === 401 ? 'LOCAL_AUTH_REQUIRED' : response.status === 429 ? 'rate_limit_exceeded' : 'LOCAL_PROVIDER_ERROR';
        throw new BridgeError(502, SAFE_CODES.has(code) ? code : fallback);
      }
      const contentType = response.headers.get('content-type');
      if (!response.body || (contentType !== null && !contentType.includes('text/event-stream'))) throw new BridgeError(502, 'LOCAL_RESPONSE_INVALID');
      job.raw.status = 'in_progress';
      for await (const item of events(response.body, job.controller.signal)) {
        if (job.deleted || !PENDING.has(job.raw.status)) break;
        if (item.data === '[DONE]') continue;
        let event;
        try { event = JSON.parse(item.data); } catch { throw new BridgeError(502, 'LOCAL_RESPONSE_INVALID'); }
        if (!event || typeof event !== 'object' || Array.isArray(event)) throw new BridgeError(502, 'LOCAL_RESPONSE_INVALID');
        const type = event.type || item.event;
        if (type === 'response.output_text.delta' && typeof event.delta === 'string') {
          setText(job, (outputText(job.raw.output) || '') + event.delta);
          publish(job, 'delta', { text: event.delta });
        } else if (['response.completed', 'response.failed', 'response.incomplete', 'error'].includes(type)) {
          const result = event.response || {};
          const text = outputText(result.output);
          if (text) setText(job, text);
          job.raw.usage = { input_tokens: tokenCount(result.usage?.input_tokens), output_tokens: tokenCount(result.usage?.output_tokens) };
          if (type === 'response.completed') await finish(job, 'completed');
          else if (type === 'response.incomplete') await finish(job, 'incomplete', 'LOCAL_RESPONSE_INCOMPLETE');
          else await finish(job, 'failed', safeCode(result.error?.code || event.code || event.error?.code));
          break;
        }
      }
      if (PENDING.has(job.raw.status) && !job.deleted) await finish(job, 'failed', 'LOCAL_RESPONSE_INTERRUPTED');
    } catch (error) {
      if (!job.deleted && PENDING.has(job.raw.status)) await finish(job, 'failed', error instanceof BridgeError ? error.code : 'LOCAL_RESPONSE_INTERRUPTED');
    } finally { clearTimeout(timer); }
  }

  function cancelAll() {
    if (cancelling) return cancelling;
    generation++;
    catalogCache = null;
    catalogLoad?.controller.abort();
    catalogLoad = null;
    cancelling = (async () => {
      await Promise.allSettled([...loads.values()]);
      await Promise.allSettled([...jobs.values()].map(job => finish(job, 'cancelled', 'LOCAL_CANCELLED')));
      await Promise.allSettled([...tasks]);
    })().finally(() => { cancelling = null; });
    return cancelling;
  }

  return {
    async handle(req, res) {
      const path = (req.url || '').split('?')[0];
      if (!path.startsWith('/__local-ai/')) return false;
      try {
        const supplied = Buffer.from(typeof req.headers.authorization === 'string' ? req.headers.authorization : '');
        if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) throw new BridgeError(401, 'LOCAL_BRIDGE_UNAUTHORIZED');
        if (closed) throw new BridgeError(503, 'LOCAL_PROCESS_STOPPED');
        if (cancelling) throw new BridgeError(409, 'LOCAL_CANCELLED');
        if (path === MODELS_PATH) {
          if (req.method !== 'GET') throw new BridgeError(405, 'LOCAL_METHOD_NOT_ALLOWED');
          const acceptedGeneration = generation;
          try {
            const token = await accessToken();
            if (closed) throw new BridgeError(503, 'LOCAL_PROCESS_STOPPED');
            if (acceptedGeneration !== generation) throw new BridgeError(409, 'LOCAL_CANCELLED');
            send(res, 200, await modelCatalog(token, acceptedGeneration));
          } catch (error) {
            if (!(error instanceof BridgeError) || error.code !== 'LOCAL_AUTH_REQUIRED') throw error;
            catalogCache = null;
            send(res, 200, { connected: false, models: [], error: 'LOCAL_AUTH_REQUIRED' });
          }
        } else if (path === PREFIX) {
          if (req.method !== 'POST') throw new BridgeError(405, 'LOCAL_METHOD_NOT_ALLOWED');
          const acceptedGeneration = generation;
          const raw = validateInference(await readJSON(req));
          if (closed) throw new BridgeError(503, 'LOCAL_PROCESS_STOPPED');
          if (cancelling || acceptedGeneration !== generation) throw new BridgeError(409, 'LOCAL_CANCELLED');
          if (active >= 3) throw new BridgeError(429, 'rate_limit_exceeded');
          active++; let launched = false;
          try {
            const token = await accessToken();
            if (closed) throw new BridgeError(503, 'LOCAL_PROCESS_STOPPED');
            if (acceptedGeneration !== generation) throw new BridgeError(409, 'LOCAL_CANCELLED');
            const catalog = await modelCatalog(token, acceptedGeneration);
            const model = catalog.models.find(model => model.id === raw.model);
            if (!model) throw new BridgeError(400, 'LOCAL_MODEL_NOT_AVAILABLE');
            const request = inferenceRequest(raw, model);
            if (closed) throw new BridgeError(503, 'LOCAL_PROCESS_STOPPED');
            if (acceptedGeneration !== generation) throw new BridgeError(409, 'LOCAL_CANCELLED');
            const job = newJob({ id: `resp_local_${randomUUID()}`, object: 'response', status: 'queued', created_at: Date.now() / 1_000,
              completed_at: null, output: [], usage: { input_tokens: 0, output_tokens: 0 }, error: null });
            jobs.set(job.raw.id, job);
            await persist(job);
            if (closed || job.deleted) throw new BridgeError(503, 'LOCAL_PROCESS_STOPPED');
            if (acceptedGeneration !== generation) throw new BridgeError(409, 'LOCAL_CANCELLED');
            send(res, 200, job.raw);
            const task = run(job, request, token).catch(() => {}).finally(() => { active--; tasks.delete(task); });
            tasks.add(task); launched = true;
          } finally { if (!launched) active--; }
        } else {
          const rest = path.startsWith(`${PREFIX}/`) ? path.slice(PREFIX.length + 1) : '';
          const [id, suffix, extra] = rest.split('/');
          if (!ID.test(id || '') || extra !== undefined || (suffix !== undefined && !['cancel', 'events'].includes(suffix))) throw new BridgeError(404, 'LOCAL_RESPONSE_NOT_FOUND');
          if ((suffix === 'cancel' && req.method !== 'POST') || (suffix === 'events' && req.method !== 'GET')
              || (suffix === undefined && !['GET', 'DELETE'].includes(req.method))) throw new BridgeError(405, 'LOCAL_METHOD_NOT_ALLOWED');
          const job = await getJob(id);
          if (!job) throw new BridgeError(404, 'LOCAL_RESPONSE_NOT_FOUND');
          if (suffix === 'events') {
            res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-store',
              Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
            const listener = (event, value) => {
              if (res.writableEnded) return;
              res.write(`event: ${event}\ndata: ${JSON.stringify(value)}\n\n`);
              if (event === 'complete') res.end();
            };
            // Register before sending the snapshot so no upstream delta can be missed.
            job.listeners.add(listener);
            listener('snapshot', { text: outputText(job.raw.output) || '' });
            if (!PENDING.has(job.raw.status)) listener('complete', { status: job.raw.status });
            const heartbeat = setInterval(() => { if (!res.writableEnded) res.write(': keep-alive\n\n'); }, 10_000);
            const cleanup = () => { clearInterval(heartbeat); job.listeners.delete(listener); };
            res.once('close', cleanup);
            res.once('finish', cleanup);
          } else if (req.method === 'DELETE') {
            publish(job, 'complete', { status: 'cancelled' });
            job.deleted = true; job.controller.abort();
            await job.writes.catch(() => {});
            await unlink(filename(id)).catch(error => { if (error.code !== 'ENOENT') throw error; });
            jobs.delete(id);
            send(res, 200, { id, object: 'response.deleted', deleted: true });
          } else {
            if (suffix === 'cancel') await finish(job, 'cancelled', 'LOCAL_CANCELLED');
            await job.writes;
            send(res, 200, job.raw);
          }
        }
      } catch (error) {
        if (!res.headersSent) send(res, error instanceof BridgeError ? error.status : 500, { error: errorBody(error instanceof BridgeError ? error.code : 'LOCAL_STORAGE_FAILED') });
        else if (!res.writableEnded) res.end();
      }
      return true;
    },
    cancelAll,
    async close() {
      closed = true;
      await cancelAll();
      await Promise.allSettled([...jobs.values()].map(job => job.writes));
    },
  };
}
