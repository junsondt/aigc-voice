import { mkdtempSync, readFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const TOKEN = 'sk-test-only';
export const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 1)]);
export const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(64, 2)]);
export const WAV = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVE'), Buffer.alloc(64, 3)]);
export const MP3 = Buffer.concat([Buffer.from('ID3'), Buffer.alloc(64, 4)]);

// 2026-12-30 从真实的 /models 取得的能力，只留测试用到的模型。
const base = { open: true, imageMin: 0, imageMax: 0, videoMin: 0, videoMax: 0, audioMin: 0, audioMax: 0, ratios: [], durations: [], resolutions: [], defaultResolution: null };
const res = (...ids) => ids.map((id) => ({ id }));
const MODELS = [
  { ...base, model: 'qwen-image-2.1', label: 'Qwen Image 2.1', outputType: 'IMAGE', imageMax: 10, ratios: ['1:1', '16:9', '9:16'], resolutions: res('720p', '1080p', '2k'), defaultResolution: '1080p' },
  { ...base, model: 'ascent-x3-quality-lite', label: 'Ascent X3', outputType: 'VIDEO', imageMax: 9, videoMax: 3, audioMax: 3, ratios: ['16:9', '9:16'], durations: [5, 6, 7, 8], resolutions: res('480p', '720p', '1080p'), defaultResolution: '720p' },
  { ...base, model: 'scail2-replacement', label: 'SCAIL-2', outputType: 'VIDEO', imageMin: 1, imageMax: 4, videoMin: 1, videoMax: 1, ratios: ['16:9'] },
  { ...base, model: 'ascent-music3', label: 'Ascent Music 3', outputType: 'AUDIO', durations: [30, 60, 120] },
  { ...base, model: 'ascent-voice-clone', label: 'Ascent Speech', outputType: 'AUDIO', audioMin: 1, audioMax: 1 },
  { ...base, model: 'ascent-dialogue-2', label: 'Ascent Dialogue', outputType: 'AUDIO', audioMin: 2, audioMax: 2 },
];

const listen = (server) => new Promise((done) => server.listen(0, '127.0.0.1', () => done(`http://127.0.0.1:${server.address().port}`)));
const bodyOf = async (req) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks);
};

/** 模拟 Ascent 和它背后的对象存储。两者端口不同，可以检查 Key 有没有泄露给存储。 */
export async function startAscent() {
  const state = { tasks: new Map(), submissions: [], calls: [], storage: [], polls: 0, pollsBeforeDone: 1, price: 0.2, submitFault: undefined, finalStatus: 'SUCCESS', breakDownloads: false, directLinks: true, onQuote: undefined };
  let storageUrl;
  const storage = http.createServer(async (req, res) => {
    const body = await bodyOf(req);
    state.storage.push({ method: req.method, url: req.url, auth: req.headers.authorization, body });
    if (req.method === 'POST') return res.writeHead(204).end();
    if (state.breakDownloads) return res.writeHead(500).end();
    const type = req.url.split('/').pop().split('?')[0];
    res.writeHead(200).end({ IMAGE: PNG, VIDEO: MP4, AUDIO: MP3 }[type]);
  });
  storageUrl = await listen(storage);
  const api = http.createServer(async (req, res) => {
    const raw = await bodyOf(req);
    const path = req.url.replace('/api/v1', '');
    state.calls.push(`${req.method} ${path}`);
    const json = (status, value, headers = {}) => res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(value));
    const fail = (status, code, headers) => json(status, { error: { code, message: `说明 ${code}` } }, headers);
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return fail(401, 'INVALID_API_KEY');
    const body = raw.length ? JSON.parse(raw) : undefined;
    if (path === '/models') return json(200, MODELS);
    if (path === '/generations/quote') {
      state.onQuote?.();
      return json(200, { amount: state.price, currency: 'CNY' });
    }
    if (path === '/prompts/optimize') return json(200, { optimizedPrompt: `优化：${body.prompt}` });
    if (path === '/assets/upload-url') {
      const n = state.storage.length;
      return json(200, { method: 'POST', uploadUrl: `${storageUrl}/upload`, fields: { key: `k${n}` }, assetUrl: `${storageUrl}/asset-${n}`, assetId: body.contentType.startsWith('image/') ? `api_img_${n}` : undefined });
    }
    if (path === '/videos' && req.method === 'POST') {
      const key = req.headers['idempotency-key'];
      const accept = () => {
        if (!state.tasks.has(key)) {
          state.submissions.push({ key, body });
          state.tasks.set(key, { taskId: `tsk_${state.submissions.length}`, outputType: MODELS.find((m) => m.model === body.model).outputType, polls: 0 });
        }
        return state.tasks.get(key).taskId;
      };
      const fault = state.submitFault?.(state.submissions.length);
      if (fault === 'accept-then-drop') { accept(); return req.socket.destroy(); }
      if (fault === 'drop') return req.socket.destroy();
      if (fault) return fail(...fault);
      return json(202, { taskId: accept(), status: 'PROCESSING' });
    }
    const byRequest = /^\/videos\/by-request\/(.+)$/.exec(path);
    if (byRequest) {
      const task = state.tasks.get(byRequest[1]);
      return task && !state.hideByRequest ? json(200, { taskId: task.taskId, status: 'PROCESSING' }) : fail(404, 'TASK_NOT_FOUND');
    }
    const one = /^\/videos\/(tsk_\d+)(\/content)?$/.exec(path);
    const task = one && [...state.tasks.values()].find((item) => item.taskId === one[1]);
    if (!task) return fail(404, 'TASK_NOT_FOUND');
    if (one[2]) return res.writeHead(302, { location: `${storageUrl}/${task.outputType}?signature=secret` }).end();
    task.polls += 1;
    if (task.polls <= state.pollsBeforeDone) return json(200, { taskId: task.taskId, status: 'PROCESSING' });
    if (state.finalStatus === 'FAILED') return json(200, { taskId: task.taskId, status: 'FAILED', errorMsg: '参考素材不可用' });
    return json(200, { taskId: task.taskId, status: 'SUCCESS', costAmount: state.price, videoUrl: `${task.taskId}.bin`, downloadUrl: task.outputType === 'VIDEO' && state.directLinks ? `${storageUrl}/VIDEO?signature=secret` : undefined });
  });
  const url = await listen(api);
  return { state, url: `${url}/api/v1`, close: () => { for (const s of [api, storage]) { s.closeAllConnections(); s.close(); } } };
}

/** 模拟平台：登记工具、当前调用信息、键值存储和工作区。 */
export async function loadPlugin(ascentUrl, config = {}) {
  const { default: plugin } = await import('../index.ts');
  const store = new Map();
  const tools = new Map();
  const logs = [];
  const workspace = mkdtempSync(join(tmpdir(), 'bb-ws-'));
  let current;
  const log = (message) => logs.push(message);
  plugin.register({
    get pluginConfig() { return current ? { apiBaseUrl: ascentUrl, apiToken: TOKEN, ...config } : undefined; },
    logger: { info: log, warn: log, error: log },
    runtime: {
      getCallContext: () => current,
      state: {
        get: async (key) => structuredClone(store.get(key)),
        set: async (key, value) => void store.set(key, structuredClone(value)),
        delete: async (key) => void store.delete(key),
        update: async (key, fn) => { const next = structuredClone(fn(structuredClone(store.get(key)))); store.set(key, next); return next; },
      },
    },
    registerTool: (tool) => tools.set(tool.name, tool),
    registerPromptContribution() {},
  });
  const files = { 'files/uploads/a.png': PNG, 'files/uploads/v.wav': WAV, 'files/uploads/w.mp3': MP3, 'files/uploads/fake.png': Buffer.from('not an image at all') };
  const run = async (name, args = {}, overrides = {}) => {
    const prompts = [];
    const registered = [];
    current = {
      agentId: 'agent', sessionId: 'session', authenticatedUserId: 'user-a', workspaceDir: workspace, workspacePathPrefix: 'files/',
      registerFile: async (path) => void registered.push(path),
      requestCheckpoint: async (request) => { prompts.push(request.payload); return { decision: 'allow' }; },
      endpointIo: {
        resolveDefaultEndpoint: () => ({ type: 'session' }),
        fileOp: async ({ path }) => (files[path] ? { ok: true, text: files[path].toString('base64') } : { ok: false, error: '文件不存在' }),
      },
      ...overrides,
    };
    try {
      const result = await tools.get(name).execute('call', args);
      return { result, prompts, registered, saved: registered.map((path) => readFileSync(path)) };
    } finally {
      current = undefined;
    }
  };
  return { plugin, tools, store, logs, workspace, run };
}
