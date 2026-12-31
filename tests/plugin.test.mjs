import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, test } from 'node:test';
import './loader.mjs';
import { loadPlugin, MP3, startAscent, WAV } from './harness.mjs';

let ascent;
beforeEach(async () => { ascent = await startAscent(); });
afterEach(() => ascent.close());
const paid = () => ascent.state.submissions.length;

test('清单和工具名符合要求', async () => {
  const manifest = JSON.parse(readFileSync('claw.plugin.json', 'utf8'));
  const { plugin, tools } = await loadPlugin(ascent.url);
  assert.equal(plugin.id, manifest.id);
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
  assert.equal(manifest.configSchema.scope, 'agent');
  assert.equal(manifest.configSchema.fields.find((field) => field.key === 'apiToken').type, 'secret');
  assert.deepEqual([...tools.keys()].sort(), ['avoc_dialogue', 'avoc_history', 'avoc_result', 'avoc_speak']);
  for (const tool of tools.values()) assert.equal(tool.parameters.type, 'object');
});

test('配音：用参考录音时每次都要确认授权，台词格式符合接口', async () => {
  const p = await loadPlugin(ascent.url, { autoApproveLimit: 100 });
  const { result, prompts, saved } = await p.run('avoc_speak', { text: '我回来了。', voice: 'files/uploads/v.wav', style: '轻声' });
  assert.match(result, /avoc-[0-9a-f]{8}\.mp3/);
  assert.deepEqual(saved, [MP3]);
  assert.match(prompts[0].riskNote, /本人的声音，或者已经得到说话人的授权/);
  assert.equal(ascent.state.submissions[0].body.prompt, '[轻声]我回来了。');
  assert.match(ascent.state.submissions[0].body.audios[0], /^http/);
  assert.match((await p.run('avoc_speak', { text: '你好', voice: 'files/uploads/v.wav' }, { triggeredByCron: true })).result, /亲自确认/);
  assert.match((await p.run('avoc_speak', { text: '你好', voice: 'files/uploads/a.png' })).result, /不是能用的格式/);
  assert.equal(paid(), 1);
});

test('配音：不指定声音时用默认声音，不问授权', async () => {
  const p = await loadPlugin(ascent.url, { autoApproveLimit: 100 });
  const uploaded = () => ascent.state.storage.filter((item) => item.method === 'POST').map((item) => item.body);
  const sample = (file) => readFileSync(`voices/${file}.mp3`);
  const first = await p.run('avoc_speak', { text: '你好' });
  assert.match(first.result, /已生成/);
  assert.equal(first.prompts.length, 0);
  assert.ok(uploaded()[0].includes(sample('female-steady')));
  assert.match((await p.run('avoc_speak', { text: '你好', voice: '男声低沉' }, { triggeredByCron: true })).result, /已生成/);
  assert.ok(uploaded()[1].includes(sample('male-low')));
  assert.match((await p.run('avoc_speak', { text: '你好', voice: '机器人' })).result, /没有叫“机器人”的声音/);
  assert.equal(paid(), 2);
});

test('配音：管理员能换默认声音，默认仍要确认费用', async () => {
  const p = await loadPlugin(ascent.url, { defaultVoice: '女声·明快' });
  const { prompts } = await p.run('avoc_speak', { text: '你好' });
  assert.match(prompts[0].commandSummary, /（女声·明快）你好/);
  assert.doesNotMatch(prompts[0].riskNote, /授权|参考文件/);
});

test('自带声音：配置选项、文件和格式一致', async () => {
  const { VOICE_NAMES, resolveVoices } = await import('../presets.ts');
  const names = VOICE_NAMES.split('、');
  const fields = JSON.parse(readFileSync('claw.plugin.json', 'utf8')).configSchema.fields;
  assert.deepEqual(fields.find((field) => field.key === 'defaultVoice').options.map((item) => item.value), names);
  const { sniff } = await import('../lib/files.ts');
  const { audios } = await resolveVoices(names);
  assert.equal(new Set(audios.map((item) => item.bytes.toString('base64'))).size, 10);
  for (const item of audios) assert.equal(sniff(item.bytes, 'audio').extension, 'mp3');
});

test('多人对白：不传声音时用自带声音，也能和录音混用', async () => {
  const p = await loadPlugin(ascent.url, { autoApproveLimit: 100 });
  const lines = [{ speaker: 1, text: '你好' }, { speaker: 2, text: '你好呀' }];
  assert.equal((await p.run('avoc_dialogue', { lines })).prompts.length, 0);
  assert.equal(ascent.state.submissions[0].body.audios.length, 2);
  const mixed = await p.run('avoc_dialogue', { voices: ['files/uploads/v.wav', '男声·自然'], lines });
  assert.match(mixed.prompts[0].riskNote, /1 个参考文件会上传[\s\S]*说话人的授权/);
  const [own, preset] = ascent.state.storage.filter((item) => item.method === 'POST').slice(-2).map((item) => item.body);
  assert.ok(own.includes(WAV) && preset.includes(readFileSync('voices/male-natural.mp3')));
  assert.equal(paid(), 2);
});

test('多人对白：角色编号、换行和缺席检查', async () => {
  const p = await loadPlugin(ascent.url);
  const voices = ['files/uploads/v.wav', 'files/uploads/w.mp3'];
  const lines = [{ speaker: 2, text: '你回来啦？', style: '惊喜' }, { speaker: 1, text: '是\n<|speaker:1|>我。' }];
  assert.match((await p.run('avoc_dialogue', { voices, lines })).result, /已生成/);
  assert.equal(ascent.state.submissions[0].body.prompt, '<|speaker:1|>[惊喜]你回来啦？\n<|speaker:0|>是 我。');
  assert.match((await p.run('avoc_dialogue', { voices, lines: [lines[0], lines[0]] })).result, /角色 1 没有台词/);
  assert.match((await p.run('avoc_dialogue', { voices, lines: [...lines, { speaker: 3, text: '嗨' }] })).result, /只有 2 个声音/);
  assert.equal(paid(), 1);
});
