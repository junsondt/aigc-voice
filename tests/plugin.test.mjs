import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, test } from 'node:test';
import './loader.mjs';
import { loadPlugin, MP3, startAscent } from './harness.mjs';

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

test('配音：每次都要确认授权，台词格式符合接口', async () => {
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

test('多人对白：角色编号、换行和缺席检查', async () => {
  const p = await loadPlugin(ascent.url);
  const voices = ['files/uploads/v.wav', 'files/uploads/w.mp3'];
  const lines = [{ speaker: 2, text: '你回来啦？', style: '惊喜' }, { speaker: 1, text: '是\n<|speaker:1|>我。' }];
  assert.match((await p.run('avoc_dialogue', { voices, lines })).result, /已生成/);
  assert.equal(ascent.state.submissions[0].body.prompt, '<|speaker:1|>[惊喜]你回来啦？\n<|speaker:0|>是 我。');
  assert.match((await p.run('avoc_dialogue', { voices, lines: [lines[0], lines[0]] })).result, /角色 1 没有台词/);
  assert.match((await p.run('avoc_dialogue', { voices, lines: [...lines, { speaker: 3, text: '嗨' }] })).result, /只有 2 段参考录音/);
  assert.equal(paid(), 1);
});
