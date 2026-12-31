// 读写当前对话的工作区。
import { createWriteStream } from 'node:fs';
import { copyFile, mkdir, mkdtemp, open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ToolCallContext } from '@claw-company/plugin-sdk';
import { AscentError, openArtifact, withTimeout, type Asset, type Config, type OutputType, type Task } from './ascent';

const MAX_FILE_BYTES = 30 * 1024 * 1024;
const MAX_TOTAL_BYTES = 100 * 1024 * 1024;
/** base64 比原文件大三分之一，指南要求大于 1.4 倍。 */
const MAX_BASE64_CHARS = Math.ceil(MAX_FILE_BYTES * 1.4) + 1024;
const DOWNLOAD_TIMEOUT_MS = 15 * 60_000;

export type MediaKind = 'image' | 'video' | 'audio';

const KIND_NAME: Record<MediaKind, string> = {
  image: 'JPG、PNG 或 WebP 图片',
  video: 'MP4 或 WebM 视频',
  audio: 'MP3、WAV 或 M4A 音频',
};

/** 参考文件有问题时抛出，说明直接给 AI 看。 */
export class FileProblem extends Error {}

/** 按文件内容判断类型，不相信扩展名。 */
export function sniff(bytes: Uint8Array, kind: MediaKind): { contentType: string; extension: string } | undefined {
  const text = (start: number, end: number) => String.fromCharCode(...bytes.subarray(start, end));
  const [b0 = 0, b1 = 0, b2 = 0, b3 = 0] = bytes;
  if (kind === 'image') {
    if (b0 === 0x89 && text(1, 4) === 'PNG') return { contentType: 'image/png', extension: 'png' };
    if (b0 === 0xff && b1 === 0xd8 && b2 === 0xff) return { contentType: 'image/jpeg', extension: 'jpg' };
    if (text(0, 4) === 'RIFF' && text(8, 12) === 'WEBP') return { contentType: 'image/webp', extension: 'webp' };
    return undefined;
  }
  const isMp4 = text(4, 8) === 'ftyp';
  if (kind === 'video') {
    if (isMp4) return { contentType: 'video/mp4', extension: 'mp4' };
    if (b0 === 0x1a && b1 === 0x45 && b2 === 0xdf && b3 === 0xa3) return { contentType: 'video/webm', extension: 'webm' };
    return undefined;
  }
  if (isMp4) return { contentType: 'audio/mp4', extension: 'm4a' };
  if (text(0, 4) === 'RIFF' && text(8, 12) === 'WAVE') return { contentType: 'audio/wav', extension: 'wav' };
  // MP3 帧头。layer 位是 0 的是 AAC，不算。
  if (text(0, 3) === 'ID3' || (b0 === 0xff && (b1 & 0xe0) === 0xe0 && (b1 & 0x06) !== 0)) {
    return { contentType: 'audio/mpeg', extension: 'mp3' };
  }
  return undefined;
}

/** 从工作区读取参考文件。只接受工作区里的路径，不接受网址。插件自带的素材已经读好，原样放回原来的位置。 */
export async function readReferences(ctx: ToolCallContext, references: (string | Asset)[], kind: MediaKind): Promise<Asset[]> {
  const assets: Asset[] = [];
  let total = 0;
  for (const path of references) {
    if (typeof path !== 'string') {
      assets.push(path);
      continue;
    }
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(path)) {
      throw new FileProblem('参考文件只能用当前对话工作区里的文件，不能用网址。请让用户先把文件上传到对话里。');
    }
    const file = await ctx.endpointIo.fileOp({ op: 'read', path, maxChars: MAX_BASE64_CHARS });
    if (!file.ok) throw new FileProblem(`没有读到文件 ${path}：${file.error}`);
    if (file.text.length >= MAX_BASE64_CHARS) throw new FileProblem(`文件 ${path} 超过 30 MB，请换一个小一些的文件。`);
    const bytes = Buffer.from(file.text, 'base64');
    if (bytes.byteLength > MAX_FILE_BYTES) throw new FileProblem(`文件 ${path} 超过 30 MB，请换一个小一些的文件。`);
    const type = sniff(bytes, kind);
    if (!type) throw new FileProblem(`文件 ${path} 不是能用的格式，需要 ${KIND_NAME[kind]}。`);
    total += bytes.byteLength;
    if (total > MAX_TOTAL_BYTES) throw new FileProblem('参考文件合计超过 100 MB，请减少几个。');
    assets.push({ bytes, ...type });
  }
  return assets;
}

/** 当前工作区能不能保存图片、音视频。要在收费之前检查。 */
export function canSave(ctx: ToolCallContext): boolean {
  return Boolean(ctx.workspaceDir && ctx.registerFile) && ctx.endpointIo.resolveDefaultEndpoint().type !== 'device';
}

const KIND_OF: Record<OutputType, MediaKind> = { IMAGE: 'image', VIDEO: 'video', AUDIO: 'audio' };
/** 内容识别不出来时，只接受这些扩展名。 */
const OTHER_EXTENSIONS: Record<MediaKind, string[]> = {
  image: ['png', 'jpg', 'jpeg', 'webp', 'gif'],
  video: ['mp4', 'webm', 'mov'],
  audio: ['mp3', 'wav', 'm4a', 'aac', 'ogg', 'flac'],
};

/** 下载生成结果，存进工作区的 aigc 目录，返回给 AI 用的路径。baseName 由插件决定。 */
export async function saveArtifact(
  ctx: ToolCallContext,
  config: Config,
  task: Task,
  outputType: OutputType,
  baseName: string,
): Promise<string> {
  if (!canSave(ctx) || !ctx.workspaceDir || !ctx.registerFile) {
    throw new FileProblem('当前工作区在用户的电脑上，不能保存这类文件，请改用云端工作区。');
  }
  const stop = ctx.abortSignal;
  const signal = withTimeout(DOWNLOAD_TIMEOUT_MS, stop);
  // 先写到临时目录，下载中断时不会在工作区留下残缺的文件。
  const temporary = await mkdtemp(join(tmpdir(), 'aigc-'));
  try {
    const partial = join(temporary, 'download');
    try {
      const stream = await openArtifact(config, task, signal);
      await pipeline(Readable.fromWeb(stream as Parameters<typeof Readable.fromWeb>[0]), createWriteStream(partial), { signal });
    } catch (error) {
      if (stop?.aborted || error instanceof AscentError) throw error;
      // 原始报错可能带有签名地址，不往外传。
      throw new AscentError('生成结果没有下载完整', { category: 'unavailable' });
    }

    const head = Buffer.alloc(16);
    const handle = await open(partial, 'r');
    try {
      await handle.read(head, 0, 16, 0);
    } finally {
      await handle.close();
    }
    const kind = KIND_OF[outputType];
    const named = /\.([a-z0-9]+)$/i.exec(task.videoUrl ?? '')?.[1]?.toLowerCase() ?? '';
    const extension = sniff(head, kind)?.extension ?? (OTHER_EXTENSIONS[kind].includes(named) ? named : undefined);
    if (!extension) throw new AscentError('生成服务返回的不是媒体文件', { category: 'unavailable' });

    const name = `${baseName}.${extension}`;
    const directory = join(ctx.workspaceDir, 'aigc');
    await mkdir(directory, { recursive: true });
    const target = join(directory, name);
    await copyFile(partial, target);
    await ctx.registerFile(target);
    return `${ctx.workspacePathPrefix ?? ''}aigc/${name}`;
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}
