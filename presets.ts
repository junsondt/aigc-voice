// 插件自带的声音。录音由开源模型合成，来源和许可见 voices/README.md。
import { readFile } from 'node:fs/promises';
import type { Asset } from './lib/ascent';

/** 名字按实测的音高和语速取，同时是 AI 选声音的依据。 */
const VOICES: Record<string, string> = {
  '女声·平稳': 'female-steady',
  '女声·明快': 'female-bright',
  '女声·低沉': 'female-low',
  '女声·舒缓': 'female-gentle',
  '女声·高亮': 'female-high',
  '男声·自然': 'male-natural',
  '男声·低沉': 'male-low',
  '男声·利落': 'male-brisk',
  '男声·舒缓': 'male-gentle',
  '男声·高亮': 'male-high',
};

export const VOICE_NAMES = Object.keys(VOICES).join('、');
export const SPEAK_DEFAULT = '女声·平稳';
export const DIALOGUE_DEFAULTS = ['女声·平稳', '男声·自然', '女声·明快'];

/** 用户和 AI 常把间隔号写成别的符号或者省略。 */
const plain = (name: string) => name.replace(/[\s·・•.\-—_]/g, '');
const BY_NAME = new Map(Object.entries(VOICES).map(([name, file]) => [plain(name), { name, file }]));

export interface ResolvedVoices {
  /** 自带的声音已经读好，用户的录音仍是工作区路径。 */
  audios: (string | Asset)[];
  /** 弹窗里显示用了哪些声音。 */
  label: string;
  /** 用到了用户提供的录音，要请用户确认授权。 */
  needsConsent: boolean;
}

/** 名字对得上的用自带声音，像路径的当作用户的录音。 */
export async function resolveVoices(voices: string[]): Promise<ResolvedVoices | { problem: string }> {
  const audios: (string | Asset)[] = [];
  const labels: string[] = [];
  for (const voice of voices) {
    const builtIn = BY_NAME.get(plain(voice));
    if (builtIn) {
      const bytes = await readFile(new URL(`./voices/${builtIn.file}.mp3`, import.meta.url));
      audios.push({ bytes, contentType: 'audio/mpeg', extension: 'mp3' });
      labels.push(builtIn.name);
    } else if (/[/\\]|\.\w+$/.test(voice)) {
      audios.push(voice);
      labels.push('参考录音');
    } else {
      return { problem: `没有叫“${voice}”的声音。自带的有：${VOICE_NAMES}。也可以用用户上传的录音，填它在工作区里的完整路径。没有提交，也没有收费。` };
    }
  }
  return { audios, label: labels.join('、'), needsConsent: audios.some((audio) => typeof audio === 'string') };
}
