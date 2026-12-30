// Ascent 生成接口的客户端。
import type { ToolFailureReport } from '@claw-company/plugin-sdk';

const DEFAULT_BASE_URL = 'https://api-generate.creator.ascent-ai.cn/api/v1';
const REQUEST_TIMEOUT_MS = 60_000;
const OPTIMIZE_TIMEOUT_MS = 180_000;
const UPLOAD_TIMEOUT_MS = 300_000;
const MAX_ATTEMPTS = 3;
const MAX_RETRY_WAIT_MS = 30_000;

export interface Config {
  apiBaseUrl: string;
  apiToken: string;
  /** 报价不超过这个金额（元）时不弹窗。0 表示收费的任务每次都弹窗。 */
  autoApproveLimit: number;
  /** 提交后最多在工具里等多久，超过后先返回任务编号。 */
  waitMs: number;
}

export type OutputType = 'IMAGE' | 'VIDEO' | 'AUDIO';

export interface Model {
  model: string;
  label: string;
  outputType: OutputType;
  open: boolean;
  needImages?: boolean;
  needImageOrVideo?: boolean;
  imageInputMode?: string;
  imageMin?: number;
  imageMax?: number;
  videoMin?: number;
  videoMax?: number;
  audioMin?: number;
  audioMax?: number;
  ratios?: string[];
  durations?: number[];
  resolutions?: { id: string }[];
  defaultResolution?: string | null;
}

/** POST /videos 的请求体。 */
export interface Spec {
  model: string;
  prompt: string;
  images?: string[];
  videos?: string[];
  audios?: string[];
  duration?: number;
  ratio?: string;
  resolution?: string;
}

export interface Task {
  taskId: string;
  status: string;
  outputType?: OutputType;
  costAmount?: number | null;
  videoUrl?: string | null;
  downloadUrl?: string | null;
  artifactExpired?: boolean;
  errorCode?: string | null;
  errorMsg?: string | null;
  processingMessage?: string | null;
}

export class AscentError extends Error {
  failure: ToolFailureReport;
  /** 提交请求中断，不能确定生成服务有没有受理。 */
  outcomeUnknown: boolean;

  constructor(message: string, failure: ToolFailureReport, outcomeUnknown = false) {
    super(message);
    this.failure = failure;
    this.outcomeUnknown = outcomeUnknown;
  }
}

export function readConfig(raw: Record<string, unknown> = {}): Config {
  const apiBaseUrl = (String(raw.apiBaseUrl ?? '').trim() || DEFAULT_BASE_URL).replace(/\/+$/, '');
  if (!/^https?:\/\//.test(apiBaseUrl)) {
    throw new AscentError('生成服务地址要以 http:// 或 https:// 开头，请联系管理员修改配置。', { category: 'bad_request' });
  }
  const apiToken = String(raw.apiToken ?? '').trim();
  if (!apiToken) throw new AscentError('没有填写 API Key', { category: 'auth' });
  const limit = Number(raw.autoApproveLimit);
  const minutes = Number(raw.waitMinutes);
  return {
    apiBaseUrl,
    apiToken,
    autoApproveLimit: Number.isFinite(limit) && limit > 0 ? limit : 0,
    // 平台限制单个工具最长 60 分钟，留出下载的时间。
    waitMs: (minutes > 0 ? Math.min(minutes, 40) : 10) * 60_000,
  };
}

/** 可以被用户的“停止”打断的等待。 */
export function sleep(ms: number, stop?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (stop?.aborted) return reject(stop.reason);
    const onStop = () => {
      clearTimeout(timer);
      reject(stop?.reason);
    };
    const timer = setTimeout(() => {
      stop?.removeEventListener('abort', onStop);
      resolve();
    }, ms);
    stop?.addEventListener('abort', onStop, { once: true });
  });
}

export function withTimeout(ms: number, stop?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(ms);
  return stop ? AbortSignal.any([timeout, stop]) : timeout;
}

/** 按状态码和错误码决定告诉平台哪一类失败。 */
export function toFailure(status: number, text: string, retryAfter: string | null): AscentError {
  let code = '';
  let message = '';
  try {
    const parsed = JSON.parse(text) as { error?: { code?: string; message?: string } };
    code = String(parsed.error?.code ?? '');
    message = String(parsed.error?.message ?? '');
  } catch {
    // 网关返回的错误页不是 JSON，用状态码判断就够了。
  }
  const report: ToolFailureReport = { httpStatus: status };
  if (/^[A-Z][A-Z0-9_]*$/.test(code)) report.code = code;
  const say = (fallback: string) => (message ? `生成服务没有接受请求：${message}（${code || status}）` : fallback);

  if (status === 402 || code === 'API_KEY_SPENDING_LIMIT_EXCEEDED') {
    return new AscentError('余额或本月预算不足', { ...report, category: 'quota' });
  }
  if (status === 401 || code === 'API_KEY_DISABLED' || code === 'API_KEY_EXPIRED') {
    return new AscentError('API Key 无效或已停用', { ...report, category: 'auth' });
  }
  // 换一个模型或换一段内容就能继续，所以让 AI 看到原文。
  if (code === 'MODEL_NOT_OPEN' || code === 'CONTENT_BLOCKED') {
    return new AscentError(say('请求被拒绝'), { ...report, category: 'bad_request' });
  }
  if (status === 403) return new AscentError(say('没有权限'), { ...report, category: 'permission' });
  if (status === 429) {
    return new AscentError('生成服务限流或排队已满', {
      ...report,
      category: 'rate_limited',
      retryAfterSeconds: Number(retryAfter) || undefined,
    });
  }
  if (status >= 500) return new AscentError('生成服务出错了', { ...report, category: 'unavailable' });
  return new AscentError(say(`生成服务没有接受请求（HTTP ${status}）`), { ...report, category: 'bad_request' });
}

interface RequestOptions {
  body?: unknown;
  stop?: AbortSignal;
  timeoutMs?: number;
  /** 提交生成任务时填写。有它才允许把中断报告成“结果未知”。 */
  idempotencyKey?: string;
}

async function request<T>(config: Config, method: 'GET' | 'POST', path: string, options: RequestOptions = {}): Promise<T> {
  const { body, stop, idempotencyKey } = options;
  const headers: Record<string, string> = { authorization: `Bearer ${config.apiToken}` };
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (idempotencyKey) headers['idempotency-key'] = idempotencyKey;
  const payload = body === undefined ? undefined : JSON.stringify(body);
  // 提交时只要有一次中断，后面即使被限流，也不能说明没有受理。
  let ambiguous = false;

  for (let attempt = 1; ; attempt += 1) {
    const signal = withTimeout(options.timeoutMs ?? REQUEST_TIMEOUT_MS, stop);
    let failure: AscentError;
    let retryable: boolean;
    try {
      const response = await fetch(`${config.apiBaseUrl}${path}`, { method, headers, body: payload, signal });
      const text = await response.text();
      if (response.ok) return JSON.parse(text) as T;
      failure = toFailure(response.status, text, response.headers.get('retry-after'));
      const code = failure.failure.code ?? '';
      const inProgress = code === 'REQUEST_IN_PROGRESS';
      if (response.status >= 500 || inProgress) ambiguous = true;
      retryable =
        inProgress ||
        (response.status === 429 && !code.startsWith('CONCURRENCY')) ||
        // 素材还没有保存完时，文档要求先核对原请求，不直接重发。
        (response.status >= 500 && code !== 'STORAGE_BACKUP_PENDING');
    } catch (error) {
      if (stop?.aborted) throw error;
      ambiguous = true;
      retryable = true;
      const timedOut = error instanceof Error && error.name === 'TimeoutError';
      failure = new AscentError(timedOut ? '生成服务没有按时返回' : '连不上生成服务', {
        category: timedOut ? 'timeout' : 'unavailable',
      });
    }

    const waitMs = Math.max(1000 * 2 ** attempt, (failure.failure.retryAfterSeconds ?? 0) * 1000);
    if (!retryable || attempt >= MAX_ATTEMPTS || waitMs > MAX_RETRY_WAIT_MS) {
      const transient = failure.failure.category !== 'bad_request' || failure.failure.code === 'REQUEST_IN_PROGRESS';
      if (idempotencyKey && ambiguous && transient) {
        throw new AscentError('提交中断，不能确定有没有受理', { ...failure.failure, category: 'timeout' }, true);
      }
      throw failure;
    }
    await sleep(waitMs, stop);
  }
}

export function listModels(config: Config, stop?: AbortSignal): Promise<Model[]> {
  return request<Model[]>(config, 'GET', '/models', { stop });
}

/** 查询报价，单位是元。免费，不会创建任务。 */
export async function quote(config: Config, spec: Spec, stop?: AbortSignal): Promise<number> {
  const { model, prompt, duration, ratio, resolution } = spec;
  const result = await request<{ amount?: unknown }>(config, 'POST', '/generations/quote', {
    body: { model, prompt, duration, ratio, resolution },
    stop,
  });
  if (typeof result.amount !== 'number' || !Number.isFinite(result.amount)) {
    throw new AscentError('报价接口没有返回金额', { category: 'unavailable' });
  }
  return result.amount;
}

/** 按目标模型改写提示词，免费。服务返回空内容时沿用原文。 */
export async function optimizePrompt(
  config: Config,
  spec: Spec,
  counts: { images: number; videos: number; audios: number },
  stop?: AbortSignal,
): Promise<string> {
  const result = await request<{ optimizedPrompt?: string }>(config, 'POST', '/prompts/optimize', {
    body: {
      prompt: spec.prompt,
      model: spec.model,
      imageCount: counts.images,
      videoCount: counts.videos,
      audioCount: counts.audios,
      duration: spec.duration,
      ratio: spec.ratio,
    },
    stop,
    timeoutMs: OPTIMIZE_TIMEOUT_MS,
  });
  return result.optimizedPrompt?.trim() || spec.prompt;
}

/** 提交生成任务，会产生费用。requestId 是幂等键，中断后用它找回任务。 */
export async function submit(config: Config, spec: Spec, requestId: string, stop?: AbortSignal): Promise<string> {
  const result = await request<{ taskId?: string }>(config, 'POST', '/videos', {
    body: spec,
    idempotencyKey: requestId,
    stop,
  });
  if (!result.taskId) throw new AscentError('提交后没有收到任务号', { category: 'timeout' }, true);
  return result.taskId;
}

/** 用提交时的幂等键找回任务号。没有查到时返回 undefined，这不代表一定没有受理。 */
export async function findByRequest(config: Config, requestId: string, stop?: AbortSignal): Promise<string | undefined> {
  try {
    const found = await request<{ taskId?: string }>(config, 'GET', `/videos/by-request/${encodeURIComponent(requestId)}`, { stop });
    return found.taskId;
  } catch (error) {
    if (error instanceof AscentError && error.failure.httpStatus === 404) return undefined;
    throw error;
  }
}

export function getTask(config: Config, taskId: string, stop?: AbortSignal): Promise<Task> {
  return request<Task>(config, 'GET', `/videos/${encodeURIComponent(taskId)}`, { stop });
}

export interface Asset {
  bytes: Uint8Array;
  contentType: string;
  extension: string;
}

interface UploadTicket {
  method: string;
  uploadUrl: string;
  fields: Record<string, string>;
  assetUrl: string;
  assetId?: string;
}

/** 上传一个参考文件，返回提交任务时使用的引用。API Key 不发给存储服务。 */
export async function uploadAsset(config: Config, asset: Asset, stop?: AbortSignal): Promise<string> {
  // 文件名由插件决定，不把用户的文件名传给外部服务。
  const filename = `reference.${asset.extension}`;
  const ticket = await request<UploadTicket>(config, 'POST', '/assets/upload-url', {
    body: { filename, contentType: asset.contentType, sizeBytes: asset.bytes.byteLength },
    stop,
  });
  const form = new FormData();
  for (const [key, value] of Object.entries(ticket.fields)) form.append(key, value);
  // 存储服务要求 file 是最后一个字段。
  form.append('file', new Blob([new Uint8Array(asset.bytes)], { type: asset.contentType }), filename);
  let status: number;
  try {
    const response = await fetch(ticket.uploadUrl, {
      method: ticket.method,
      body: form,
      redirect: 'manual',
      signal: withTimeout(UPLOAD_TIMEOUT_MS, stop),
    });
    status = response.status;
    await response.body?.cancel();
  } catch (error) {
    if (stop?.aborted) throw error;
    // 原始报错可能带有签名地址，不往外传。
    throw new AscentError('参考文件没有上传成功', { category: 'unavailable' });
  }
  if (status < 200 || status >= 300) {
    throw new AscentError('参考文件没有上传成功', { category: 'unavailable', httpStatus: status });
  }
  return asset.contentType.startsWith('image/') && ticket.assetId ? ticket.assetId : ticket.assetUrl;
}

/** 打开生成结果的下载流。视频优先用签名直链，直链不带 API Key。 */
export async function openArtifact(config: Config, task: Task, signal: AbortSignal): Promise<ReadableStream<Uint8Array>> {
  if (task.downloadUrl && /^https?:\/\//.test(task.downloadUrl)) {
    try {
      const direct = await fetch(task.downloadUrl, { signal });
      if (direct.ok && direct.body) return direct.body;
      await direct.body?.cancel();
    } catch (error) {
      if (signal.aborted) throw error;
    }
  }
  let response: Response;
  try {
    // 跳转到存储服务时，fetch 会自动去掉 authorization。
    response = await fetch(`${config.apiBaseUrl}/videos/${encodeURIComponent(task.taskId)}/content`, {
      headers: { authorization: `Bearer ${config.apiToken}` },
      signal,
    });
  } catch (error) {
    if (signal.aborted) throw error;
    throw new AscentError('生成结果没有下载成功', { category: 'unavailable' });
  }
  if (!response.ok || !response.body) {
    throw toFailure(response.status, await response.text(), response.headers.get('retry-after'));
  }
  return response.body;
}
