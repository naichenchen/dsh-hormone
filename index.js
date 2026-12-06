/**
 * dsh-hormone · 情绪状态机插件
 *
 * 职责：
 *   1. 每轮用户消息 → 更新情绪状态（spawn hormone-state.mjs update）
 *   2. 每轮对话前 → 注入「表达指导」（spawn hormone-prompt.mjs）
 *   3. 提供服务接口 → 记忆看板读取实时状态
 *
 * 设计原则（见 dsh-memory/design/hormone-design.md）：
 *   情绪改变措辞，绝不改变事实。
 *   三条底线写死在注入文本里，不是装饰。
 */

import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { stat as fsStat } from 'node:fs/promises';

const HORMONE_ROOT = path.join(os.homedir(), '.dsh', '.dsh-hormone');
const STATE_FILE = HORMONE_ROOT + '\\state.json';
const TOOLS = path.join(os.homedir(), '.dsh', 'memory-tools');
const CLI_STATE = TOOLS + '\\hormone-state.mjs';
const CLI_PROMPT = TOOLS + '\\hormone-prompt.mjs';

export const inject = ['tools', 'systemPrompt'];

/* 注入顺序：紧跟在记忆索引之后（记忆是 CONTEXT_ORDER，这里是 +1） */
const CONTEXT_ORDER = 21;

export function apply(ctx) {
  const fs = ctx.get?.('fs') || null;
  void fs;

  /* ══════ 1. 状态注入 ══════ */
  let lastText = '';
  let lastMtime = 0;
  let lastReadAt = 0;
  let lastErr = null;

  async function buildText() {
    try {
      const st = await fsStat(STATE_FILE).catch(() => null);
      if (!st) return '';

      const now = Date.now();
      /* mtime 未变 + 60 秒内读过 → 缓存 */
      if (st.mtimeMs === lastMtime && now - lastReadAt < 60000) return lastText;

      lastMtime = st.mtimeMs;
      lastReadAt = now;

      const out = await runCli(CLI_PROMPT, []);
      lastText = (out && !out.startsWith('(无注入')) ? out : '';
      lastErr = null;
      return lastText;
    } catch (e) {
      lastErr = String((e && e.message) || e);
      return '';
    }
  }

  ctx.systemPrompt.context({
    name: 'hormone:state',
    order: CONTEXT_ORDER,
    required: false,
    interpolate: false,
    text: () => buildText(),
  });

  /* ══════ 2. 用户消息 → 更新状态 ══════ */
  ctx.on('session/event', (session, event) => {
    try {
      if (!event || event.type !== 'user/message') return;

      const raw = event.data;
      /* 兼容两种结构：data 直接是 message，或 data.message */
      const msg = (raw && raw.content !== undefined) ? raw : (raw && raw.message) || raw;

      /* 白名单：只处理真人消息（source.kind === 'user'）。
         黑名单会漏——已经踩过：除了 runtime-context，还有 time-context、
         repeat-tool-reminder、agent-instructions 等等，全都会伪装成 user/message。
         用白名单一次解决，新增的系统注入自动被排除。 */
      const srcKind = msg && msg.source && msg.source.kind;
      if (srcKind !== 'user') return;

      let text = '';
      if (typeof msg?.content === 'string') text = msg.content;
      else if (Array.isArray(msg?.content)) {
        text = msg.content.filter((c) => c && c.type === 'text').map((c) => c.text || '').join('\n');
      }
      if (!text || !text.trim()) return;

      const compact = text.replace(/\s+/g, ' ').slice(0, 400);

      /* 异步不阻塞 */
      const child = spawn(process.execPath, [CLI_STATE, 'update', compact], { stdio: 'ignore' });
      child.on('error', () => { /* 情绪更新失败不影响对话 */ });
      if (child.unref) child.unref();
    } catch { /* 静默：情绪层故障不能影响对话 */ }
  });

  /* ══════ 3. 供看板调用的读取接口 ══════ */
  /* 通过 tools 暴露一个只读工具，记忆看板可以调 */
  if (ctx.tools && typeof ctx.tools.register === 'function') {
    ctx.tools.register({
      name: 'hormone',
      description: '情绪状态查询。action: show(当前状态) / history(放下的记忆) / reset(重置基线)。只读，不改对话内容。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['show', 'history', 'reset'], description: 'show=看当前状态 / history=看已放下的 / reset=重置' },
        },
        required: ['action'],
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            ok: { type: 'boolean' },
            result: { type: 'string' },
          },
          required: ['ok', 'result'],
        },
        render: (_args, value) => [{ type: 'text', text: String(value?.result ?? '') }],
      },
      async execute(params) {
        const action = params && params.action;
        if (action === 'reset') {
          const out = await runCli(CLI_STATE, ['reset']);
          return { ok: true, result: out || '已重置' };
        }
        if (action === 'history') {
          const out = await runCli(CLI_STATE, ['history']);
          return { ok: true, result: out || '（无记录）' };
        }
        const out = await runCli(CLI_STATE, ['show']);
        return { ok: true, result: out || '（无状态）' };
      },
    });
  }
}

/* ══════ 子进程调用 ══════ */
function runCli(script, args) {
  return new Promise((resolve) => {
    try {
      const child = spawn(process.execPath, [script, ...args], {
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      let buf = '';
      child.stdout.on('data', (d) => { buf += d; });
      child.on('error', () => resolve(''));
      child.on('exit', () => resolve(buf.trim()));
      setTimeout(() => { try { child.kill(); } catch { /* 已退出 */ } resolve(buf.trim()); }, 4000);
    } catch {
      resolve('');
    }
  });
}
