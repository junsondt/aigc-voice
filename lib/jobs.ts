// 生成任务的完整流程：校验 → 报价 → 确认 → 上传 → 提交 → 等待 → 保存。
import { randomUUID } from 'node:crypto';
import { toolFailureDetails, type ClawPluginApi, type ToolCallContext } from '@claw-company/plugin-sdk';
import {
  AscentError,
  findByRequest,
  getTask,
  listModels,
  optimizePrompt,
  quote,
  readConfig,
  sleep,
  submit,
  uploadAsset,
  type Asset,
  type Config,
  type Model,
  type OutputType,
  type Spec,
} from './ascent';
import { canSave, FileProblem, readReferences, saveArtifact } from './files';

const POLL_MS = 5_000;
const KEEP_JOBS = 50;
/** 报价超过这个时间后，提交前重新核对一次。 */
const QUOTE_FRESH_MS = 60_000;
/** 请求体上限是 64 KiB，给素材地址留出空间。 */
const MAX_PROMPT_BYTES = 48 * 1024;

export const NO_USER = '没有识别到当前用户，请登录后再试。';

export interface PluginKind {
  /** 工具名的开头，例如 aimg。 */
  prefix: string;
  /** 产物的叫法，例如 图片。 */
  noun: string;
  outputType: OutputType;
  /** 这个插件能用哪些模型。 */
  accepts?: (model: Model) => boolean;
}

interface Job {
  id: string;
  /** 提交时的幂等键，中断后用它找回任务。 */
  requestId: string;
  taskId?: string;
  state: 'unconfirmed' | 'submitted' | 'done' | 'failed';
  title: string;
  model: string;
  quoted: number;
  createdAt: string;
}

export interface GenerateRequest {
  model: string;
  prompt: string;
  images?: string[];
  videos?: string[];
  /** 工作区里的路径，或者插件自带的素材。 */
  audios?: (string | Asset)[];
  duration?: number;
  ratio?: string;
  resolution?: string;
  count?: number;
  optimize?: boolean;
  /** 弹窗里显示的内容摘要，不传则用提示词。 */
  title?: string;
  /** 不管金额多少都要用户确认的理由，例如声音授权。 */
  mustConfirm?: string;
}

/** 当前用户的平台账号 ID。所有任务都按它隔离。 */
function userOf(ctx: ToolCallContext | undefined): string | undefined {
  return ctx?.authenticatedUserId || undefined;
}

/** 把失败的类别交给平台，平台会告诉 AI 下一步该怎么做。 */
export function failed(error: unknown) {
  if (error instanceof FileProblem) return error.message;
  if (!(error instanceof AscentError)) throw error;
  return {
    content: [{ type: 'text', text: error.message }],
    isError: true,
    details: toolFailureDetails(error.failure),
  };
}

const jobsKey = (userId: string) => `jobs:${userId}`;

async function saveJob(api: ClawPluginApi, userId: string, job: Job): Promise<void> {
  await api.runtime.state.update<Job[]>(jobsKey(userId), (current) =>
    [job, ...(current ?? []).filter((item) => item.id !== job.id)]
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, KEEP_JOBS),
  );
}

async function loadJobs(api: ClawPluginApi, userId: string): Promise<Job[]> {
  return (await api.runtime.state.get<Job[]>(jobsKey(userId))) ?? [];
}

const yuan = (amount: number) => `${Number(amount.toFixed(4))} 元`;
const shorten = (value: string, max: number) => {
  const chars = [...value.replace(/\s+/g, ' ').trim()];
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : chars.join('');
};

function usable(models: Model[], kind: PluginKind): Model[] {
  return models.filter((model) => model.open && model.outputType === kind.outputType && (kind.accepts?.(model) ?? true));
}

interface Counts {
  images: number;
  videos: number;
  audios: number;
}

/** 按模型目录检查参数，有问题时返回给 AI 的说明。报价接口不检查比例和素材数量，所以要自己查。 */
export function checkSpec(model: Model, spec: Spec, counts: Counts): string | undefined {
  const problems: string[] = [];
  const pick = (name: string, value: unknown, allowed: readonly unknown[]) => {
    if (value === undefined || allowed.includes(value)) return;
    problems.push(allowed.length ? `${name}只能是 ${allowed.join('、')}` : `不能指定${name}，请去掉这个参数`);
  };
  pick('画面比例', spec.ratio, model.ratios ?? []);
  pick('时长（秒）', spec.duration, model.durations ?? []);
  pick('清晰度', spec.resolution, (model.resolutions ?? []).map((item) => item.id));
  const range = (name: string, count: number, min = 0, max = 0) => {
    if (count >= min && count <= max) return;
    problems.push(max === 0 ? `不支持${name}` : `${name}要 ${min === max ? min : `${min}～${max}`} 个，现在是 ${count} 个`);
  };
  range('参考图', counts.images, Math.max(model.imageMin ?? 0, model.needImages ? 1 : 0), model.imageMax);
  range('参考视频', counts.videos, model.videoMin, model.videoMax);
  range('参考音频', counts.audios, model.audioMin, model.audioMax);
  if (model.needImageOrVideo && counts.images + counts.videos === 0) problems.push('至少要有一张参考图或一段参考视频');
  return problems.length ? `模型 ${model.model} 的要求不满足：${problems.join('；')}。没有提交，也没有收费。` : undefined;
}

/** 请用户确认费用。得到同意时返回 undefined，否则返回给 AI 的说明。 */
async function approve(
  ctx: ToolCallContext,
  config: Config,
  total: number,
  summary: string,
  risks: string[],
  mustConfirm: boolean,
): Promise<string | undefined> {
  if (!mustConfirm && total <= config.autoApproveLimit) return undefined;
  if (ctx.triggeredByCron) {
    return mustConfirm
      ? '这类任务每次都要用户亲自确认，不能在定时任务里执行。没有提交，也没有收费。'
      : `定时任务里没有人确认费用。这次预计 ${yuan(total)}，超过了管理员设置的免确认金额 ${yuan(config.autoApproveLimit)}。没有提交，也没有收费。`;
  }
  const answer = await ctx.requestCheckpoint?.({
    type: 'confirm',
    payload: { commandSummary: summary, riskNote: risks.join('') },
  });
  if (answer?.decision === 'allow') return undefined;
  if (!answer) return '当前渠道不能弹窗确认费用，请用户到 BetterBuddy 网页上操作。没有提交，也没有收费。';
  return '没有得到用户同意，没有提交，也没有收费。';
}

/** 等任务完成并保存文件，返回给 AI 的说明。 */
async function settle(
  api: ClawPluginApi,
  ctx: ToolCallContext,
  config: Config,
  kind: PluginKind,
  userId: string,
  job: Job,
): Promise<string> {
  const again = `稍后用 ${kind.prefix}_result 查询编号 ${job.id}，不要重新生成，以免重复收费。`;
  let taskId = job.taskId;
  if (!taskId) {
    taskId = await findByRequest(config, job.requestId, ctx.abortSignal);
    if (!taskId) {
      return `任务 ${job.id} 提交时中断，目前在生成服务里没有查到，但不能确定没有受理。${again}如果一直查不到，请管理员在 Ascent 控制台按请求 ID ${job.requestId} 核对。`;
    }
    job = { ...job, taskId, state: 'submitted' };
    await saveJob(api, userId, job);
  }

  const deadline = Date.now() + config.waitMs;
  for (;;) {
    const task = await getTask(config, taskId, ctx.abortSignal);
    if (task.status === 'FAILED') {
      await saveJob(api, userId, { ...job, state: 'failed' });
      return `任务 ${job.id} 生成失败：${task.errorMsg || task.errorCode || '生成服务没有说明原因'}。`;
    }
    if (task.status === 'SUCCESS') {
      if (task.artifactExpired) return `任务 ${job.id} 的文件已经过了保留期，不能再下载。`;
      const path = await saveArtifact(ctx, config, task, kind.outputType, `${kind.prefix}-${job.id}`);
      await saveJob(api, userId, { ...job, state: 'done' });
      const cost = typeof task.costAmount === 'number' ? `，实际费用 ${yuan(task.costAmount)}` : '';
      return `${kind.noun}已生成，编号 ${job.id}，文件：${path}${cost}。`;
    }
    if (Date.now() + POLL_MS > deadline) return `任务 ${job.id} 还在生成。${again}`;
    await sleep(POLL_MS, ctx.abortSignal);
  }
}

/** 提交一个任务。提交前先记下编号，中断后还能找回。 */
async function start(
  api: ClawPluginApi,
  config: Config,
  userId: string,
  spec: Spec,
  title: string,
  quoted: number,
  stop?: AbortSignal,
): Promise<Job> {
  const requestId = randomUUID();
  const job: Job = {
    id: requestId.slice(0, 8),
    requestId,
    state: 'unconfirmed',
    title,
    model: spec.model,
    quoted,
    createdAt: new Date().toISOString(),
  };
  await saveJob(api, userId, job);
  try {
    const submitted: Job = { ...job, taskId: await submit(config, spec, requestId, stop), state: 'submitted' };
    await saveJob(api, userId, submitted);
    return submitted;
  } catch (error) {
    if (error instanceof AscentError && error.outcomeUnknown) return job;
    // 用户点了“停止”时，请求可能已经发出，保留“待确认”的记录。
    if (!stop?.aborted) await saveJob(api, userId, { ...job, state: 'failed' });
    throw error;
  }
}

export async function generate(api: ClawPluginApi, kind: PluginKind, input: GenerateRequest) {
  const ctx = api.runtime.getCallContext();
  const userId = userOf(ctx);
  if (!ctx || !userId) return NO_USER;
  // 存不了文件时，不要先收费再报错。
  if (!canSave(ctx)) return `当前工作区在用户的电脑上，不能保存${kind.noun}，请改用云端工作区。没有提交，也没有收费。`;

  try {
    const config = readConfig(api.pluginConfig);
    const stop = ctx.abortSignal;
    if (!input.prompt.trim()) return '内容是空的，请先写好再生成。';

    const models = usable(await listModels(config, stop), kind);
    const model = models.find((item) => item.model === input.model);
    if (!model) {
      return `模型 ${input.model} 现在不能用。可以用的有：${models.map((item) => item.model).join('、') || '无'}。没有提交，也没有收费。`;
    }

    // 默认值写明白，弹窗里才能显示用户真正会得到的规格。
    const spec: Spec = {
      model: model.model,
      prompt: input.prompt.trim(),
      duration: input.duration ?? model.durations?.[0],
      ratio: input.ratio ?? (model.ratios?.includes('16:9') ? '16:9' : model.ratios?.[0]),
      resolution: input.resolution ?? model.defaultResolution ?? undefined,
    };
    const counts: Counts = {
      images: input.images?.length ?? 0,
      videos: input.videos?.length ?? 0,
      audios: input.audios?.length ?? 0,
    };
    const problem = checkSpec(model, spec, counts);
    if (problem) return problem;

    const images = await readReferences(ctx, input.images ?? [], 'image');
    const videos = await readReferences(ctx, input.videos ?? [], 'video');
    const audios = await readReferences(ctx, input.audios ?? [], 'audio');
    const own = [...(input.images ?? []), ...(input.videos ?? []), ...(input.audios ?? [])].filter((item) => typeof item === 'string').length;

    if (input.optimize) spec.prompt = await optimizePrompt(config, spec, counts, stop);
    if (Buffer.byteLength(spec.prompt) > MAX_PROMPT_BYTES) return '内容太长了，请缩短或分成几次生成。没有提交，也没有收费。';

    const count = input.count ?? 1;
    const unit = await quote(config, spec, stop);
    const quotedAt = Date.now();
    const title = shorten(input.title ?? input.prompt, 60);
    const shape = [spec.duration && `${spec.duration} 秒`, spec.ratio, spec.resolution].filter(Boolean).join('，');
    const refusal = await approve(
      ctx,
      config,
      unit * count,
      `生成${kind.noun}${count > 1 ? ` ×${count}` : ''}，预计 ${yuan(unit * count)}。模型 ${model.label}${shape ? `，${shape}` : ''}。内容：${title}`,
      [
        '费用从公司的 Ascent 账号扣除，提交后不能撤销。',
        own ? `${own} 个参考文件会上传到 Ascent。` : '',
        input.mustConfirm ?? '',
      ],
      Boolean(input.mustConfirm),
    );
    if (refusal) return refusal;
    stop?.throwIfAborted();

    // 弹窗最长可以等 72 小时，价格可能已经变了。
    if (Date.now() - quotedAt > QUOTE_FRESH_MS) {
      const current = await quote(config, spec, stop);
      if (current > unit) {
        return `等待确认期间价格从 ${yuan(unit * count)} 变成了 ${yuan(current * count)}，没有提交，也没有收费。请告诉用户新的价格，用户同意后重新发起。`;
      }
    }

    const upload = async (assets: Asset[]) => {
      const uploaded: string[] = [];
      for (const asset of assets) uploaded.push(await uploadAsset(config, asset, stop));
      return uploaded.length ? uploaded : undefined;
    };
    spec.images = await upload(images);
    spec.videos = await upload(videos);
    spec.audios = await upload(audios);

    const jobs: Job[] = [];
    let interrupted: AscentError | undefined;
    for (let index = 0; index < count; index += 1) {
      try {
        jobs.push(await start(api, config, userId, spec, title, unit, stop));
      } catch (error) {
        if (!(error instanceof AscentError) || jobs.length === 0) throw error;
        interrupted = error;
        break;
      }
    }
    api.logger.info(`${kind.prefix}_generate user=${userId} model=${spec.model} jobs=${jobs.map((job) => job.id).join(',')}`);

    const lines = await Promise.all(
      jobs.map(async (job) => {
        try {
          return await settle(api, ctx, config, kind, userId, job);
        } catch (error) {
          if (stop?.aborted || !(error instanceof AscentError || error instanceof FileProblem)) throw error;
          // 任务已经提交，要让 AI 知道编号，而不是报告失败后重新生成。
          return `任务 ${job.id} 已提交，但暂时没有取到结果（${error.message}）。稍后用 ${kind.prefix}_result 查询，不要重新生成，以免重复收费。`;
        }
      }),
    );
    if (interrupted) lines.push(`只提交了 ${jobs.length} 个，其余没有提交：${interrupted.message}。`);
    if (input.optimize) lines.push(`优化后的提示词：${spec.prompt}`);
    return lines.join('\n');
  } catch (error) {
    return failed(error);
  }
}

/** 每个插件都有的两个工具：查询结果、查看记录。 */
export function registerJobTools(api: ClawPluginApi, kind: PluginKind): void {
  api.registerTool({
    name: `${kind.prefix}_result`,
    alias: `取回${kind.noun}`,
    summary: `查询生成进度，完成后把${kind.noun}存进工作区`,
    dangerLevel: 'safe',
    description: `查询当前用户之前提交的${kind.noun}生成任务，完成后把文件存进当前对话的工作区并返回路径。用户问好了没有、要重新取文件，或者上一次生成返回“还在生成”“提交时中断”时调用。不收费，也不会重新生成。`,
    parameters: {
      type: 'object',
      properties: {
        job: { type: 'string', description: `任务编号，例如 3f2a91bc，从生成结果或 ${kind.prefix}_history 里取得。不传则查最近一个` },
      },
    },
    async execute(_toolCallId, args) {
      const ctx = api.runtime.getCallContext();
      const userId = userOf(ctx);
      if (!ctx || !userId) return NO_USER;
      if (!canSave(ctx)) return `当前工作区在用户的电脑上，不能保存${kind.noun}，请改用云端工作区。`;
      try {
        // 只在当前用户自己的任务里找，避免取到别人的文件。
        const jobs = await loadJobs(api, userId);
        const job = args.job ? jobs.find((item) => item.id === args.job) : jobs[0];
        if (!job) return args.job ? `没有找到任务 ${args.job}。` : `还没有生成过${kind.noun}。`;
        if (job.state === 'failed') return `任务 ${job.id} 已经失败，没有文件可以取。`;
        return await settle(api, ctx, readConfig(api.pluginConfig), kind, userId, job);
      } catch (error) {
        return failed(error);
      }
    },
  });

  api.registerTool({
    name: `${kind.prefix}_history`,
    alias: `${kind.noun}生成记录`,
    summary: `列出当前用户最近的${kind.noun}生成任务`,
    dangerLevel: 'safe',
    description: `列出当前用户自己最近提交的${kind.noun}生成任务，返回编号、内容摘要、模型、报价和上次查到的状态。用户问之前生成过什么、要找以前的${kind.noun}时调用。`,
    parameters: {
      type: 'object',
      properties: { limit: { type: 'integer', minimum: 1, maximum: KEEP_JOBS, description: '最多返回几条，不传则返回 10 条' } },
    },
    async execute(_toolCallId, args) {
      const userId = userOf(api.runtime.getCallContext());
      if (!userId) return NO_USER;
      const jobs = await loadJobs(api, userId);
      const label = { unconfirmed: '待确认', submitted: '已提交', done: '已完成', failed: '失败' };
      return {
        total: jobs.length,
        jobs: jobs.slice(0, Number(args.limit) || 10).map((job) => ({
          job: job.id,
          title: job.title,
          model: job.model,
          quotedYuan: job.quoted,
          state: label[job.state],
          createdAtUtc: job.createdAt,
        })),
      };
    },
  });
}

/** 列出可用模型的工具，图片和视频插件使用。 */
export function registerModelTool(api: ClawPluginApi, kind: PluginKind): void {
  api.registerTool({
    name: `${kind.prefix}_models`,
    alias: `${kind.noun}模型`,
    summary: `列出现在可以用的${kind.noun}模型和规格`,
    dangerLevel: 'safe',
    description: `列出现在可以用的${kind.noun}生成模型，返回每个模型支持的画面比例、清晰度、时长和参考文件数量。用户想换模型、问支持什么规格，或者生成时提示参数不支持时调用。不收费。`,
    parameters: { type: 'object', properties: {} },
    async execute() {
      const ctx = api.runtime.getCallContext();
      if (!userOf(ctx)) return NO_USER;
      try {
        const models = usable(await listModels(readConfig(api.pluginConfig), ctx?.abortSignal), kind);
        return models.map((model) => ({
          model: model.model,
          label: model.label,
          ratios: model.ratios,
          resolutions: (model.resolutions ?? []).map((item) => item.id),
          durations: model.durations,
          images: `${model.imageMin ?? 0}～${model.imageMax ?? 0}`,
          videos: `${model.videoMin ?? 0}～${model.videoMax ?? 0}`,
          audios: `${model.audioMin ?? 0}～${model.audioMax ?? 0}`,
          imageInputMode: model.imageInputMode,
        }));
      } catch (error) {
        return failed(error);
      }
    },
  });
}

export const text = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() ? value.trim() : undefined);
export const list = (value: unknown): string[] => (Array.isArray(value) ? value.map(String) : []);

/** 管理员在配置里指定的默认模型。配置只能在 execute 里读取。 */
export const defaultModel = (api: ClawPluginApi, fallback: string): string => text(api.pluginConfig?.defaultModel) ?? fallback;
