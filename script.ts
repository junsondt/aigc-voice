export interface DialogueLine {
  /** 从 1 开始，对应参考录音的顺序。 */
  speaker: number;
  text: string;
  style?: string;
}

/** 去掉换行和角色标记。换行在对白里表示换人，台词里不能出现。 */
const clean = (value: string) => value.replace(/<\|.*?\|>/g, '').replace(/\s+/g, ' ').trim();

/** 一句台词，表演提示写在最前面的方括号里。 */
export function spokenLine(text: string, style?: string): string {
  const hint = clean(style ?? '').replace(/[[\]]/g, '');
  const spoken = clean(text);
  return hint && spoken ? `[${hint}]${spoken}` : spoken;
}

/** 按接口的格式拼出对白。接口的角色编号从 0 开始。 */
export function dialogueScript(lines: DialogueLine[], speakers: number): { prompt: string } | { problem: string } {
  const spoken = new Set<number>();
  const rows: string[] = [];
  for (const line of lines) {
    if (line.speaker > speakers) return { problem: `台词里有角色 ${line.speaker}，但只有 ${speakers} 段参考录音。` };
    const row = spokenLine(line.text, line.style);
    if (!row) return { problem: `角色 ${line.speaker} 有一句台词是空的。` };
    spoken.add(line.speaker);
    rows.push(`<|speaker:${line.speaker - 1}|>${row}`);
  }
  for (let speaker = 1; speaker <= speakers; speaker += 1) {
    if (!spoken.has(speaker)) return { problem: `角色 ${speaker} 没有台词，每个角色至少要说一句。` };
  }
  return { prompt: rows.join('\n') };
}
