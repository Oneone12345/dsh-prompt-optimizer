# 架构

两半由同一个包提供，互不 import：Host 半身是普通 ESM 插件，浏览器半身是被 `__ModuleLoader__` 装载的 bundle。

```
index.js  ──┬─► lib/tools.js ──┬─► lib/seed.js      prompt_seed
            │                  ├─► lib/optimize.js  prompt_optimize
            │                  ├─► lib/bench.js     prompt_score
            │                  └─► lib/render.js
            └─► lib/client-routes.js ──► lib/rewrite.js
                                    └────► lib/config.js
client.js ──► conversation.composer.dock ──► POST /optimize、GET|PUT /settings
```

`lib/llm.js` 是唯一的模型出口（`ctx.llm.stream()` + 预算 + 并发池），其余模块都通过它调用模型。

## 模块职责

| 文件 | 职责 | 不负责 |
|---|---|---|
| `index.js` | 注册四个工具与两个 HTTP 端点 | 任何业务逻辑 |
| `lib/tools.js` | 工具声明、参数校验、产物落盘、结果摘要 | 改写与评分算法 |
| `lib/seed.js` | 任务 → 种子提示词 + 用例；格式修复一次 | 判断种子质量 |
| `lib/optimize.js` | 候选生成 → 评测 → 选优的循环 | 单条提示词的评分口径 |
| `lib/bench.js` | 逐例打分、总分计算、用例读取 | 调度与预算 |
| `lib/rewrite.js` | 输入框单次改写、成本取向附录、占位符补救 | HTTP 与持久化 |
| `lib/client-routes.js` | 端点、请求体、设置校验与写入 | 改写逻辑 |
| `lib/config.js` | 默认值、三级覆盖、用户文件读写 | 校验业务语义 |
| `lib/render.js` | 报告、diff、产物写出 | 计算分数 |
| `lib/placeholders.js` | 占位符提取与丢失检测 | 决定违约后怎么办 |
| `client.js` | dock 条目、状态机、弹层、请求 | 任何模型调用 |

## 数据流

**输入框改写**

```
click → client.js dispatch(start)
      → POST /optimize { text, prompt, unlimitedTokens }
      → lib/rewrite.js: 组装 system（指令 + 成本取向）→ ctx.llm.stream()
          ├─ 占位符全在 → 返回
          └─ 占位符丢失 → 补救一次（温度 0）→ 仍丢 → PLACEHOLDER_LOST
      → 200 → dispatch(success) + inputActions.setDraft(text)
```

**迭代闭环**

```
prompt_seed: task + pairs → generateSeed() → { prompt, cases }
                                          ↓
prompt_optimize:  evaluatePrompt(初始 prompt)            ← 基线
                  loop rounds:
                    buildFeedback(失分用例) + 变异方向 → 候选 N 个
                    候选过滤（过短 / 与当前相同 / 丢占位符）
                    evaluatePrompt(候选) → scoreOf()
                    严格更高才替换 best
                  writeArtifacts() → report.md / best.md / diff.txt
```

## 约定与实现位置

| 约定 | 实现 |
|---|---|
| 总分 = 平均分 − 长度惩罚（质量优先时为 0，且不为负） | `scoreOf()` |
| 占位符只认 `[a-z][a-z0-9_]*`；大小写不同即视为丢失 | `PLACEHOLDER_PATTERN` |
| 改写丢占位符：补救一次后仍丢则失败，不产出半成品 | `rewriteDraft()` |
| 候选丢占位符：直接丢弃，不进入评测（避免渲染期才炸） | `optimizePrompt()` |
| 恢复点只在 `idle|busy → applied` 时写入，二次优化不覆盖 | `reduceComposer()` + `originalFor()` |
| 优化后手改草稿才算需要确认（仅首尾空白差异不算） | `needsConfirm()` |
| 发送（`phase === 'sending'`）即清空恢复点 | `reduceComposer({type:'sent'})` |
| 种子只校验结构；解析失败只修一次格式 | `parseSeed()` / `generateSeed()` |
| 设置写入只覆盖 `rewritePrompt` / `unlimitedTokens` | `applySettingsPatch()` |
| 端点错误码 → HTTP 状态映射 | `STATUS_BY_CODE` |

## 测试分布

| 文件 | 覆盖 |
|---|---|
| `tests/contracts.test.mjs` | 评分公式、占位符纯函数 |
| `tests/placeholders.test.mjs` | 两条路径上的占位符违约处理 |
| `tests/client-bundle.test.mjs` | bundle 装载、槽位注册、状态机全部转移 |
| `tests/client-routes.test.mjs` | 三个端点的成功与失败路径、设置持久化 |
| `tests/seed.test.mjs` | 解析、修复路径、种子 → 闭环 |
| `tests/optimize.test.mjs` | 闭环收敛、预算耗尽、规则打分 |
| `tests/tools.test.mjs` | 工具层端到端（假 ctx） |

## 扩展点

- 新增工具：在 `lib/tools.js` 里加 `createXxxTool`，`index.js` 的工具数组追加一项。工具定义手写 JSON Schema，不引入 `@deepseek-ai/*`。
- 新增端点：在 `lib/client-routes.js` 加 handler 并登记 `STATUS_BY_CODE`，`registerClientRoutes` 里注册。
- 新增判据：`lib/bench.js` 的 `gradeCase()` 分支加一种 `grader`，`tools.js` 的参数枚举同步。
