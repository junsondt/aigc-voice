// 插件自带的声音，由开源模型按文字描述合成，来源和许可见 voices/README.md。
import { readFile } from 'node:fs/promises';
import type { Asset } from './lib/ascent';

/** 名字按适合的用途取，同时是 AI 选声音的依据。 */
const VOICES: Record<string, string> = {
  '男童·活泼': 'c01',
  '女童·活泼': 'c02',
  '女童·乖巧': 'c03',
  '女声·新闻': 'f01',
  '女声·纪录片': 'f02',
  '女声·宣传片': 'f03',
  '女声·专题': 'f04',
  '女声·电台': 'f05',
  '女声·影视': 'f06',
  '女声·老年': 'f07',
  '女声·慈祥奶奶': 'f08',
  '女声·少女': 'f09',
  '女声·活力': 'f10',
  '女声·客服': 'f11',
  '女声·老师': 'f12',
  '女声·御姐': 'f13',
  '男声·新闻': 'm01',
  '男声·纪录片': 'm02',
  '男声·宣传片': 'm03',
  '男声·专题': 'm04',
  '男声·电台': 'm05',
  '男声·影视': 'm06',
  '男声·老年': 'm07',
  '男声·老者说书': 'm08',
  '男声·少年': 'm09',
  '男声·阳光': 'm10',
  '男声·豪爽': 'm11',
  '男声·悬疑': 'm12',
  '男声·幽默': 'm13',
  '男声·促销': 'm14',
};

export const VOICE_NAMES = Object.keys(VOICES).join('、');
export const SPEAK_DEFAULT = '女声·新闻';
export const DIALOGUE_DEFAULTS = ['女声·专题', '男声·新闻', '男声·电台'];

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
