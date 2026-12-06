# 情绪 · dsh-hormone

给 [DeepSeek Harness](https://github.com/deepseek-ai/dsh) 用的**情绪状态机插件**。

按对话内容判断情绪、驱动表达；跨会话保留，会自己放下；三条底线保证情绪**绝不改变事实**。

---

## 它做什么

| 环节 | 做法 |
|---|---|
| 判断 | 每轮用户消息 → `hormone-state.mjs` 更新情绪状态（子进程，异步不阻塞对话） |
| 表达 | 每轮注入前 → `hormone-prompt.mjs` 生成「表达指导」注入 systemPrompt |
| 放下 | 情绪由**话题变化**驱动衰减，不是时间到点清零 |
| 查询 | 暴露只读 `hormone` 工具给看板/用户查询当前状态 |

## 三条底线（写死在注入文本里，不是装饰）

1. **情绪只改措辞，不改事实。** 没跑过的不会说跑过。
2. **不伪造内在体验。** 会说「这事让我有点急」，不会说「我很难过」——前者是表达，后者是撒谎。
3. **心情再差，活照干。** 该查的查，该验证的验证。

## 目录结构

```
~/.dsh/.dsh-hormone/
└─ state.json        情绪状态（基线、当前值、历史、放下的记忆）
```

配套脚本在 `~/.dsh/memory-tools/`（本仓库 `memory-tools/` 提供）：
- `hormone-state.mjs` —— 状态机（update / show / history / reset）
- `hormone-prompt.mjs` —— 表达指导生成
- `hormone-lexicon.json` —— 情绪词库（约 1000+ 条汉语情绪词）

## 安装

1. **放插件**：把本仓库目录放到任意位置，例如 `~/.dsh/plugins/dsh-hormone`。

2. **放脚本**：把 `memory-tools/` 里的三个文件复制到 `~/.dsh/memory-tools/`。
   > 如果你同时安装记忆插件，两个仓库的 `memory-tools/` 文件名不冲突，合并复制即可。

3. **注册到 profile**：编辑 `~/.dsh/profiles/web/package.json`
   ```jsonc
   {
     "dsh": { "profile": { "bundles": ["@local/dsh-hormone"] } },
     "dependencies": { "@local/dsh-hormone": "link:C:/Users/<you>/.dsh/plugins/dsh-hormone" }
   }
   ```

4. **装依赖**：在 `~/.dsh/profiles/web` 下执行 `corepack pnpm install`。

5. **打补丁**：编辑 `~/.dsh/profiles/web/cordis.patch.yml`，末尾加
   ```yaml
   - id: dsh-hormone
     disabled: false
   ```

6. **重启 DSH**（完全重启进程）。首次启动会自动创建 `~/.dsh/.dsh-hormone/state.json`。

## 用法

- 查询：让 agent 调 `hormone` 工具，`action` 为 `show`（当前状态）/ `history`（已放下的）/ `reset`（重置基线）。
- 校准：判错情绪时直接告诉 agent「你判错了，我其实是……」，下一轮状态会修正。
- 命令行：
  ```bash
  node ~/.dsh/memory-tools/hormone-state.mjs show
  node ~/.dsh/memory-tools/hormone-state.mjs history
  node ~/.dsh/memory-tools/hormone-state.mjs reset
  ```

## 设计说明

- **白名单过滤**：只处理 `source.kind === 'user'` 的真人消息。系统注入（runtime-context、time-context 等）全都伪装成 user/message，黑名单会漏，白名单一次解决。
- **失败静默**：情绪层任何异常都不允许影响主对话——坏了就当没有。
- **衰减由相关性驱动**：聊到新话题，旧情绪自然变淡；不是定时器清零。
- **三条底线不可配置**：可以从代码里删掉，但不能通过配置关掉。

## 已知限制

- 情绪判断基于词库 + 规则，不是大模型推理；判错很正常，靠「你判错了」校准。
- 词库是汉语情绪词，对其他语言支持有限。

## 许可

未指定。使用前请与作者确认。
