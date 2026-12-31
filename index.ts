import { defineClawPlugin } from '@claw-company/plugin-sdk';
import { generate, list, registerJobTools, text, type PluginKind } from './lib/jobs';
import { dialogueScript, spokenLine, type DialogueLine } from './script';
import { DIALOGUE_DEFAULTS, resolveVoices, SPEAK_DEFAULT, VOICE_NAMES } from './presets';

const KIND: PluginKind = {
  prefix: 'avoc',
  noun: '配音',
  outputType: 'AUDIO',
  // 同是音频，要求参考录音的才是配音模型。
  accepts: (model) => (model.audioMin ?? 0) > 0,
};
const CONSENT = '点“允许”表示你确认：参考录音是你本人的声音，或者已经得到说话人的授权。';

export default defineClawPlugin({
  id: 'aigc-voice',
  register(api) {
    api.registerTool({
      name: 'avoc_speak',
      alias: '生成配音',
      summary: '用自带的声音或参考录音的音色朗读文字',
      dangerLevel: 'safe',
      description:
        '朗读一段文字，返回音频在工作区里的路径。用户要配音、旁白、把文字读出来时调用。不指定声音时用默认声音，可以直接生成，不要先让用户上传录音。用户想用自己或某个人的声音时，才请用户上传本人或已获授权的录音，不要替用户找别人的声音。每次都会收费，超过免确认金额时会自动弹窗请用户确认，不要另外再问一遍价格。返回“还在生成”时改用 avoc_result，不要再次调用。',
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string', minLength: 1, maxLength: 5000, description: '要朗读的原文。数字、符号和英文缩写写成希望读出来的样子' },
          voice: { type: 'string', minLength: 1, description: `自带声音的名字，或者参考录音在工作区里的完整路径，例如 files/uploads/voice.wav，支持 MP3、WAV、M4A。不传则用默认声音。自带的声音有：${VOICE_NAMES}` },
          style: { type: 'string', maxLength: 30, description: '简短的表演提示，例如 轻声、惊喜、沉稳。不传则自然朗读' },
        },
        required: ['text'],
      },
      async execute(_toolCallId, args) {
        const voices = await resolveVoices([text(args.voice) ?? text(api.pluginConfig?.defaultVoice) ?? SPEAK_DEFAULT]);
        if ('problem' in voices) return voices.problem;
        return generate(api, KIND, {
          model: 'ascent-voice-clone',
          prompt: spokenLine(String(args.text), text(args.style)),
          title: `（${voices.label}）${String(args.text)}`,
          audios: voices.audios,
          mustConfirm: voices.needsConsent ? CONSENT : undefined,
        });
      },
    });

    api.registerTool({
      name: 'avoc_dialogue',
      alias: '生成多人对白',
      summary: '用两三个声音生成一段对白',
      dangerLevel: 'safe',
      description:
        '用两个或三个声音生成一段对白，输出一条混合音频，返回它在工作区里的路径。用户要做双人播客、访谈、情景对话、广播剧时调用。不指定声音时用自带的声音，可以直接生成，不要先让用户上传录音。每个角色至少说一句。每次都会收费，超过免确认金额时会自动弹窗请用户确认，不要另外再问一遍价格。返回“还在生成”时改用 avoc_result，不要再次调用。',
      parameters: {
        type: 'object',
        properties: {
          voices: {
            type: 'array',
            items: { type: 'string' },
            minItems: 2,
            maxItems: 3,
            description: `每个角色的声音，第一个是角色 1。可以填自带声音的名字，也可以填本人或已获授权的录音在工作区里的完整路径，两种能混用。不传则按台词里的角色数依次用 ${DIALOGUE_DEFAULTS.join('、')}。自带的声音有：${VOICE_NAMES}`,
          },
          lines: {
            type: 'array',
            minItems: 2,
            maxItems: 100,
            description: '按顺序排列的台词，同一个角色可以说多次',
            items: {
              type: 'object',
              properties: {
                speaker: { type: 'integer', minimum: 1, maximum: 3, description: '角色编号，从 1 开始，对应 voices 的顺序' },
                text: { type: 'string', minLength: 1, description: '台词原文' },
                style: { type: 'string', maxLength: 30, description: '简短的表演提示，例如 惊喜' },
              },
              required: ['speaker', 'text'],
            },
          },
        },
        required: ['lines'],
      },
      async execute(_toolCallId, args) {
        const lines = args.lines as DialogueLine[];
        const chosen = list(args.voices);
        const names = chosen.length ? chosen : DIALOGUE_DEFAULTS.slice(0, Math.max(2, ...lines.map((line) => line.speaker)));
        const script = dialogueScript(lines, names.length);
        if ('problem' in script) return script.problem;
        const voices = await resolveVoices(names);
        if ('problem' in voices) return voices.problem;
        return generate(api, KIND, {
          model: `ascent-dialogue-${names.length}`,
          prompt: script.prompt,
          title: `（${voices.label}）${lines.map((line) => `${line.speaker}：${line.text}`).join(' ')}`,
          audios: voices.audios,
          mustConfirm: voices.needsConsent ? CONSENT : undefined,
        });
      },
    });
    registerJobTools(api, KIND);
  },
});
