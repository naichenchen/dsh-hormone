/**
 * 激素状态机 · 核心算法
 *
 * 设计要点（见 design/hormone-design.md §2）：
 *   1. 衰减由「话题相关性」驱动，不按轮次也不按时间
 *   2. 三阶段：A 记着 → B 自省 → C 放下（settled）
 *   3. 跨会话保留，但每次判断前做相关性重估
 *   4. 放下的可以被新事件重新激活，但绝不主动翻旧账
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const HORMONE_DIR = path.join(os.homedir(), '.dsh', '.dsh-hormone');
const LEXICON = join(HORMONE_DIR, 'hormone-lexicon.json');
const STATE = join(HORMONE_DIR, 'state.json');
const HISTORY = join(HORMONE_DIR, 'history.jsonl');

/* ══════ 常量 ══════ */

const EMOTION_CATS = ['喜', '怒', '哀', '惧', '惊', '厌恶', '爱慕', '羞耻', '嫉妒', '平静', '复杂'];
const POLARITY = ['pos', 'neg', 'neu'];

/* 阶段阈值 */
const STAGE_AB = 0.60;   /* 高于此：A 记着 */
const STAGE_BC = 0.30;   /* 低于此：C 放下 */
const SETTLE_AT = 0.15;  /* 再低于此：标记 settled */

/* 性格特质的情绪偏向（§5） */
const TRAIT_BIAS = {
  '乐观开朗': { 喜: 0.20, 爱慕: 0.10 },
  '审慎谨慎': { 惧: 0.15, 强度上限: 0.85 },
  '内向沉静': { 表达克制: 0.5 },
  '幽默风趣': { 平静允许俏皮: 1 },
  '急躁易怒': { 怒: 0.20 },
  '消极悲观': { 哀: 0.15 },
  '中庸随和': { 强度上限: 0.75 },
};

/* ══════ 状态读写 ══════ */

function loadState() {
  if (!existsSync(STATE)) return defaultState();
  try {
    return JSON.parse(readFileSync(STATE, 'utf8'));
  } catch {
    return defaultState();
  }
}

function defaultState() {
  return {
    current: {
      emotion: '平静',
      subclass: '淡定从容',
      polarity: 'neu',
      trait: '内敛沉静',
      intensity: 0.2,
      confidence: 0.5,
      reason: '默认基线',
      since: new Date().toISOString(),
      settled: false,
    },
    history: [],
    meta: { version: 1 },
  };
}

function saveState(s) {
  mkdirSync(HORMONE_DIR, { recursive: true });
  writeFileSync(STATE, JSON.stringify(s, null, 2), 'utf8');
}

function appendHistory(rec) {
  try {
    mkdirSync(HORMONE_DIR, { recursive: true });
    const { appendFileSync } = require('node:fs');
    appendFileSync(HISTORY, JSON.stringify(rec) + '\n', 'utf8');
  } catch { /* 历史失败不影响主流程 */ }
}

/* ══════ 词库加载 ══════ */

let _lex = null;
function loadLexicon() {
  if (!_lex) _lex = JSON.parse(readFileSync(LEXICON, 'utf8'));
  return _lex;
}

/* ══════ ① 话题相关性 ══════ */
/**
 * 判断新话题与当前情绪源的相关性
 * 这是「放下曲线」的驱动核心
 *
 * @returns 0-1，1=完全相关，0=完全无关
 */
function topicRelevance(prevReason, currentText) {
  if (!prevReason || !currentText) return 0.5;

  /* 简单但有效的做法：关键词重合 + 是否同一工作对象 */
  const tokens = (s) => {
    const t = String(s).toLowerCase();
    const words = new Set();
    /* 中文 bigram */
    const cjk = t.match(/[\u4e00-\u9fa5]+/g) || [];
    for (const seg of cjk) {
      for (let i = 0; i < seg.length - 1; i++) words.add(seg.slice(i, i + 2));
    }
    /* 英文词 */
    for (const m of t.matchAll(/[a-z0-9_]{3,}/g)) words.add(m[0]);
    return words;
  };

  const a = tokens(prevReason);
  const b = tokens(currentText);
  if (!a.size || !b.size) return 0.5;

  let hit = 0;
  for (const w of b) if (a.has(w)) hit++;
  return Math.min(1, hit / Math.min(a.size, b.size) * 1.5);
}

/* 单字信号词：只有独立出现才算（避免「太好了」里的「好」被当成平静） */
const SINGLE_CHAR_SIGNALS = new Set(['嗯', '好', '行', '是', '对']);

function matchSignal(text, word) {
  if (SINGLE_CHAR_SIGNALS.has(word)) {
    /* 单字必须独立成句或用标点隔开 */
    const re = new RegExp(`(^|[，。！？、\\s])${word}([，。！？、\\s]|$)`);
    return re.test(text);
  }
  return text.includes(word);
}

/* ══════ ② 情绪判定 ══════ */
/**
 * 从对话文本判定情绪
 * 不调模型：规则优先，可解释
 */
function detectEmotion(text, context = {}) {
  const t = String(text || '');
  const lex = loadLexicon();

  /* 信号词表：情绪 → 触发词 */
  const SIGNALS = {
    喜: ['太好了', '开心', '高兴', '哈哈', '棒', '不错', '可以啊', '赞', '谢', '喜欢', '爽', '成了', '搞定', '漂亮'],
    怒: ['烦', '气', '恼', '别这样', '怎么回事', '离谱', '受不了', '别闹', '又错', '搞错'],
    哀: ['唉', '可惜', '难过', '失落', '遗憾', '算了', '心累', '委屈'],
    惧: ['怕', '担心', '万一', '不敢', '风险', '会不会', '紧张'],
    惊: ['真的假的', '没想到', '居然', '竟然', '？！', '啊？', '不会吧', '我靠'],
    厌恶: ['恶心', '膈应', '受不了这', '烦人', '别来', '服了'],
    爱慕: ['爱你', '想你', '谢谢你', '辛苦了', '抱抱', '好喜欢你'],
    羞耻: ['不好意思', '尴尬', '丢人', '我这人', '见笑了', '惭愧'],
    嫉妒: ['羡慕', '人家', '凭什么', '为什么他能', '真好命', '眼红'],
    平静: ['嗯', '好', '可以', '行', '收到', '明白了', '知道了'],
    复杂: ['又喜又忧', '哭笑不得', '五味杂陈', '不知道', '纠结', '不甘心', '心酸', '又高兴又', '又难过又', '说不清'],
  };

  let best = null, bestScore = 0;
  const hits = {};
  for (const [cat, words] of Object.entries(SIGNALS)) {
    let score = 0;
    for (const w of words) if (matchSignal(t, w)) score += 1;
    if (score > 0) hits[cat] = score;
    if (score > bestScore) { bestScore = score; best = cat; }
  }

  /* 复杂情绪优先：命中 ≥2 个不同情绪分类 → 判为「复杂」
     （「又高兴又难过」这种，单看哪个分类都像，合起来才是复杂的味道） */
  const distinctEmotions = Object.keys(hits).filter((k) => k !== '复杂');
  if (distinctEmotions.length >= 2 && !hits['复杂']) {
    const strengthSum = distinctEmotions.reduce((s, k) => s + hits[k], 0);
    return {
      emotion: '复杂',
      subclass: '五味杂陈',
      confidence: Math.min(0.9, 0.5 + strengthSum * 0.1),
      matched: strengthSum,
      reason: `同时命中 ${distinctEmotions.join('+')}`,
      mixed: distinctEmotions,
    };
  }

  /* 无信号 → 平静（不强加情绪） */
  if (!best) {
    return { emotion: '平静', confidence: 0.4, matched: 0, reason: '无明显情绪信号' };
  }

  /* 置信度：命中的信号词越多越自信 */
  const confidence = Math.min(0.9, 0.45 + bestScore * 0.12);

  /* 选子类：在该分类下按语境挑最贴近的 */
  const subs = lex.emotions[best] || {};
  const subNames = Object.keys(subs);
  /* 默认取中强度子类 */
  let subclass = subNames[0] || '淡定从容';
  if (best === '平静' && subs['淡定从容']) subclass = '淡定从容';
  if (best === '复杂' && subs['权衡取舍']) subclass = '权衡取舍';

  return {
    emotion: best,
    subclass,
    confidence,
    matched: bestScore,
    reason: `命中 ${bestScore} 个${best}信号词`,
  };
}

/* ══════ ③ 阶段计算 ══════ */
function stageOf(intensity) {
  if (intensity >= STAGE_AB) return 'A';   /* 记着 */
  if (intensity >= STAGE_BC) return 'B';   /* 自省 */
  return 'C';                               /* 放下 */
}

/* ══════ ④ 状态更新（核心） ══════ */
/**
 * 根据新对话文本更新情绪状态
 *
 * 关键逻辑：
 *   - 算出新话题与旧情绪的相关性
 *   - 相关 → 权重保持/提升
 *   - 部分相关 → 轻微下降
 *   - 无关 → 大幅下降，进入 C 阶段
 */
function update(text, opts = {}) {
  const state = loadState();
  const cur = state.current;
  const lex = loadLexicon();

  /* 1. 判断新情绪 */
  const detected = detectEmotion(text, opts);

  /* 2. 话题相关性
     基线状态（无实际事件）不参与衰减 —— 否则第一次表达情绪就会被判成「无关」直接放下
     比较对象是「上一句原话」而不是「判定理由」：判定理由是元信息，和下一句永远没有字面重合 */
  const isBaseline = cur.reason === '默认基线' || !cur.reason;
  const rel = isBaseline ? 1 : topicRelevance(cur.lastText || cur.reason, text);

  /* 3. 计算新强度 */
  let intensity;
  let sameEmotion = detected.emotion === cur.emotion;

  if (isBaseline) {
    /* 从基线起跳：按检测置信度给初始强度 */
    intensity = 0.35 + detected.confidence * 0.35;
  } else if (sameEmotion && rel >= 0.5) {
    /* 同情绪且话题相关 → 累积（但不超过 1） */
    intensity = Math.min(1, cur.intensity + 0.12);
  } else if (rel >= 0.5) {
    /* 话题相关但情绪变了 → 新情绪从检测值起跳 */
    intensity = 0.45 + detected.confidence * 0.2;
  } else if (rel >= 0.2) {
    /* 部分相关 → 平滑过渡 */
    intensity = cur.intensity * 0.7;
  } else {
    /* 无关 → 大幅退到背景 */
    intensity = Math.min(cur.intensity, 0.12);
  }

  /* 4. 性格偏向上限 */
  const bias = TRAIT_BIAS[cur.trait] || {};
  if (bias.强度上限) intensity = Math.min(intensity, bias.强度上限);
  if (bias['表达克制']) intensity *= (1 - bias['表达克制'] * 0.1);

  /* 5. 判定阶段与 settled */
  const stage = stageOf(intensity);
  const settled = intensity < SETTLE_AT && stage === 'C';

  /* 6. 组装新状态 */
  const next = {
    emotion: detected.emotion,
    subclass: detected.subclass || cur.subclass,
    polarity: polarityOf(detected.emotion),
    trait: cur.trait,
    intensity: Math.round(intensity * 100) / 100,
    confidence: detected.confidence,
    reason: detected.reason,
    since: sameEmotion ? cur.since : new Date().toISOString(),
    settled,
    stage,
    relevance: Math.round(rel * 100) / 100,
    lastText: String(text).slice(0, 100),
  };

  /* 7. 放下时记录（用于看板「放下的记忆」）*/
  if (settled && !cur.settled) {
    state.history.unshift({
      emotion: cur.emotion,
      subclass: cur.subclass,
      peakIntensity: cur.intensity,
      reason: cur.reason,
      settledAt: new Date().toISOString(),
      duration: durationBetween(cur.since, new Date()),
    });
    state.history = state.history.slice(0, 50);
  }

  state.current = next;
  saveState(state);
  appendHistory({ at: new Date().toISOString(), ...next });

  return next;
}

/* ══════ 辅助 ══════ */

function polarityOf(emotion) {
  if (['喜', '爱慕', '平静'].includes(emotion)) return 'pos';
  if (['怒', '哀', '惧', '厌恶', '羞耻', '嫉妒'].includes(emotion)) return 'neg';
  return 'neu';
}

function durationBetween(a, b) {
  const ms = new Date(b) - new Date(a);
  const min = Math.round(ms / 60000);
  if (min < 60) return min + ' 分钟';
  return Math.round(min / 60) + ' 小时';
}

/* ══════ ⑤ 取词（按状态选表达） ══════ */
/**
 * 根据当前状态，从词库取出候选表达
 * 压缩不砍维度：保留全部子类，每次只取该用的
 */
function pickWords(state, opts = {}) {
  const lex = loadLexicon();
  const { emotion, subclass, intensity } = state;
  const level = opts.level || null;   /* 字/词/成语/语句，null=全部 */
  const max = opts.max || 5;

  const subs = (lex.emotions[emotion] || {})[subclass];
  if (!subs) return [];

  /* 按强度筛选：离当前强度最近的优先 */
  const rows = subs.rows
    .filter((r) => !level || r.level === level)
    .map((r) => ({ ...r, delta: Math.abs(r.strength - intensity) }))
    .sort((a, b) => a.delta - b.delta)
    .slice(0, max);

  return rows;
}

/* ══════ CLI ══════ */

const args = process.argv.slice(2);
const cmd = args[0];

if (cmd === 'update') {
  const text = args.slice(1).join(' ');
  if (!text) { console.error('用法: node hormone-state.mjs update "对话文本"'); process.exit(1); }
  const next = update(text);
  console.log(JSON.stringify(next, null, 2));
} else if (cmd === 'show') {
  const s = loadState();
  console.log(JSON.stringify(s.current, null, 2));
} else if (cmd === 'pick') {
  const s = loadState();
  const words = pickWords(s.current);   /* 传 current，不是整个 state */
  console.log('当前状态: ' + s.current.emotion + ' · ' + s.current.subclass + ' · 强度 ' + s.current.intensity);
  console.log('');
  words.forEach((w) => {
    console.log(`  [${w.level}] ${w.expr.join(' / ')}  (强度 ${w.strength})`);
    if (w.example) console.log(`        例：${w.example}`);
  });
} else if (cmd === 'reset') {
  saveState(defaultState());
  console.log('已重置到基线');
} else if (cmd === 'history') {
  const s = loadState();
  console.log('放下的记忆: ' + s.history.length + ' 条');
  s.history.forEach((h) => {
    console.log(`  ${h.emotion}·${h.subclass}  峰值 ${h.peakIntensity}  持续 ${h.duration}`);
    console.log(`    因为：${h.reason}`);
  });
} else if (cmd === 'test') {
  runTests();
} else {
  console.log(`激素状态机

用法:
  node hormone-state.mjs update "对话文本"   更新状态
  node hormone-state.mjs show                看当前状态
  node hormone-state.mjs pick                按当前状态取词
  node hormone-state.mjs history             看放下的记忆
  node hormone-state.mjs reset               重置
  node hormone-state.mjs test                跑自测`);
}

/* ══════ 自测 ══════ */
function runTests() {
  let pass = 0, fail = 0;
  const check = (label, cond, detail) => {
    if (cond) { pass++; console.log('  PASS ' + label + (detail ? '  ' + detail : '')); }
    else { fail++; console.log('  FAIL ' + label + (detail ? '  ' + detail : '')); }
  };

  console.log('=== 1. 情绪判定 ===');
  const cases = [
    ['太好了，这个功能终于成了', '喜'],
    ['你怎么又搞错了，真烦', '怒'],
    ['唉，算了，就这样吧', '哀'],
    ['万一这个方案有问题怎么办', '惧'],
    ['真的假的？！还能这样', '惊'],
    ['爱你', '爱慕'],
    ['有点尴尬，我刚才说错了', '羞耻'],
    ['凭什么他能做成，羡慕', '嫉妒'],
    ['嗯，可以', '平静'],
    ['又高兴又难过，不知道该怎么办', '复杂'],
  ];
  for (const [text, want] of cases) {
    const r = detectEmotion(text);
    check(`「${text.slice(0, 12)}」→ ${r.emotion}`, r.emotion === want, `期望 ${want}`);
  }

  console.log('\n=== 2. 话题相关性 ===');
  check('相关内容', topicRelevance('在改记忆插件的样式', '这个记忆插件的边距不对') > 0.3);
  check('无关内容', topicRelevance('在改记忆插件的样式', '今天天气不错啊') < 0.2);

  console.log('\n=== 3. 阶段判定 ===');
  check('0.8 → A', stageOf(0.8) === 'A');
  check('0.45 → B', stageOf(0.45) === 'B');
  check('0.1 → C', stageOf(0.1) === 'C');

  console.log('\n=== 4. 放下机制 ===');
  /* 模拟：强烈情绪 → 换无关话题 → 应进入 C */
  const state0 = defaultState();
  state0.current.intensity = 0.9;
  state0.current.emotion = '怒';
  state0.current.reason = '在改记忆插件的样式';
  saveState(state0);
  const after = update('今天天气真不错');
  check('无关话题后强度下降', after.intensity < 0.3, `强度 ${after.intensity}`);
  check('进入 C 阶段', after.stage === 'C', `阶段 ${after.stage}`);

  /* 恢复 */
  saveState(defaultState());
  _lex = null;

  console.log('\n' + '='.repeat(40));
  console.log(`通过 ${pass}  失败 ${fail}`);
  process.exit(fail ? 1 : 0);
}
