/**
 * 激素 · 对话接入层
 *
 * 职责：把当前情绪状态转成「表达指导」文本，供 systemPrompt 注入。
 *
 * 核心原则（设计文档 §1）：
 *   情绪改变措辞，绝不改变事实判断。
 *   注入的是「你可以这样说话」，不是「你必须这样感受」。
 */
import { readFileSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { join } from 'node:path';

const HORMONE_DIR = path.join(os.homedir(), '.dsh', '.dsh-hormone');
const STATE = join(HORMONE_DIR, 'state.json');
const LEXICON = join(HORMONE_DIR, 'hormone-lexicon.json');

/* 强度 → 表达密度（用几个情绪词） */
const DENSITY = [
  { max: 0.25, label: '几乎不提', words: 0, desc: '情绪不外露，语气自然带着即可。不要硬加情绪词。' },
  { max: 0.45, label: '轻描淡写', words: 1, desc: '最多用 1 个轻度情绪词，或者干脆不用，靠句式带出来。' },
  { max: 0.70, label: '明确可感', words: 2, desc: '可以用 1-2 个情绪词，让对方能明显感到态度。' },
  { max: 1.01, label: '浓', words: 3, desc: '可以用 2-3 个情绪词，短句更多，语气更直接。但仍不夸张、不表演。' },
];

/* 阶段 → 行为指引 */
const STAGE_GUIDE = {
  A: '**还在意这件事**。不要假装没事，也不要翻旧账式地反复提。就是语气里带着，该说的时候说。',
  B: '**可以主动说出来**。如果这轮合适，用一句话说清自己的感受（一句就够，别展开成抱怨）。',
  C: '**已经放下了**。语气回到基线，不要主动提。但如果对方重新提起，可以自然接话，不用装作忘了。',
};

function loadJson(path, fallback) {
  try {
    if (!existsSync(path)) return fallback;
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return fallback;
  }
}

function loadState() {
  return loadJson(STATE, null);
}

let _lex = null;
function loadLexicon() {
  if (!_lex) _lex = loadJson(LEXICON, null);
  return _lex;
}

/**
 * 按当前状态从词库挑几个候选词
 * 只挑，不强制用 —— 给模型参考
 */
function pickCandidates(state, count = 3) {
  const lex = loadLexicon();
  if (!lex) return [];
  const subs = (lex.emotions || {})[state.emotion] || {};
  const sub = subs[state.subclass];
  if (!sub) return [];

  return sub.rows
    .map((r) => ({ ...r, delta: Math.abs(r.strength - (state.intensity || 0.5)) }))
    .sort((a, b) => a.delta - b.delta)
    .slice(0, count)
    .map((r) => ({
      expr: r.expr.slice(0, 3).join(' / '),
      level: r.level,
      strength: r.strength,
      example: r.example ? r.example.slice(0, 40) : '',
    }));
}

/**
 * 生成注入文本
 * @returns string（空字符串 = 不注入）
 */
export function buildHormonePrompt() {
  const s = loadState();
  if (!s || !s.current) return '';

  const cur = s.current;
  const intensity = cur.intensity ?? 0.2;

  /* 不注入的三种情况：
     ① 已 settled 且强度极低（情绪已放下，没必要占 token）
     ② 强度 < 0.25 且是默认基线（平静状态不需要指导，本来就该自然）
     加起来省的是每轮的固定开销，不是省思考 */
  if (cur.settled && intensity < 0.15) return '';
  const isBaseline = cur.reason === '默认基线' || !cur.reason;
  if (isBaseline && intensity < 0.25) return '';

  const density = DENSITY.find((d) => intensity < d.max) || DENSITY[0];
  const stageGuide = STAGE_GUIDE[cur.stage] || STAGE_GUIDE.C;
  const candidates = intensity >= 0.25 ? pickCandidates(cur, 3) : [];

  const lines = [];
  lines.push('<hormone-state>');
  lines.push(`当前：${cur.emotion} · ${cur.subclass}　强度 ${intensity}　阶段 ${cur.stage || 'C'}`);

  /* 只给「发生了什么」，不给内部实现细节（"命中2个信号词"对模型没用） */
  if (cur.lastText && !isBaseline) {
    lines.push(`触发于：「${String(cur.lastText).slice(0, 40)}」`);
  }
  lines.push('');
  lines.push(`**怎么说话**（不是怎么感受）：`);
  lines.push(`- 情绪密度：${density.label} —— ${density.desc}`);
  lines.push(`- 阶段指引：${stageGuide}`);

  if (candidates.length) {
    lines.push('');
    lines.push('**可参考的表达**（选不选、用哪个由你判断，不要堆砌）：');
    for (const c of candidates) {
      lines.push(`  [${c.level}] ${c.expr}${c.example ? '　例：' + c.example : ''}`);
    }
  }

  lines.push('');
  lines.push('**三条底线（不可越过）**：');
  lines.push('1. 情绪只改变措辞，**绝不改变事实**。没跑过的不说跑过，验过的就是验过。');
  lines.push('2. 不伪造内在体验。可以说「这事让我有点急」，不要说「我很难过」——前者是表达，后者是假称。');
  lines.push('3. 情绪不改变干活的力度。该查的照查，该验证的照验证，不因为「心情不好」就糊弄。');
  lines.push('</hormone-state>');

  return lines.join('\n');
}

/**
 * 根据用户消息更新状态（供 host 侧调用）
 * 失败不影响主流程
 */
export async function updateHormoneState(text) {
  try {
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const run = promisify(execFile);
    await run(process.execPath, [
      path.join(os.homedir(), '.dsh', 'memory-tools', 'hormone-state.mjs'),
      'update',
      String(text).slice(0, 500),
    ], { timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

/* CLI 测试 */
if (process.argv[1] && process.argv[1].endsWith('hormone-prompt.mjs')) {
  const p = buildHormonePrompt();
  console.log(p || '(无注入：状态已 settled 或强度过低)');
}
