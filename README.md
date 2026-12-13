# dsh-prompt-optimizer

DeepSeek Harness 的提示词优化插件。Host 半身提供四个工具，浏览器半身在输入框下方加一行按钮。

> **English** — A prompt optimizer plugin for DeepSeek Harness (DSH). It turns a task description into a seed prompt plus evaluation cases, then runs a `candidate → score → critique → rewrite` loop and reports what changed; the browser half adds one-click draft rewriting in the composer and a sidebar panel. Zero runtime dependencies, no build step, Node 22+.

零运行时依赖，不 import 任何 `@deepseek-ai/*`：工具定义是手写 JSON Schema，浏览器半身是手写的 ModuleLoader bundle，没有构建步骤。

## 界面

一次完整的使用流程。写一句想做的事，点「启动优化」：

<img src="docs/images/composer-before.png" alt="输入框里写着「帮我看看这段代码有啥问题」，下方有启动优化按钮" width="720">

草稿被整体替换成带输出契约的指令，同时出现「恢复原文」：

<img src="docs/images/composer-after.png" alt="同一输入框已被改写为结构化指令，按钮行多出「恢复原文」" width="720">

11 个字变成约 100 个字，多出来的是**执行者不猜也知道怎么做**的部分：逐条列出、每条含位置与判定依据、无问题时的输出、没给代码时的处理。

左侧栏入口（与「插件」「自动化任务」并列）：

<img src="docs/images/sidebar-entry.png" alt="左侧栏中的「提示词优化」入口" width="260">

面板：开关、改写提示词编辑、最近优化、工具说明（这张是首次安装的空态）：

<img src="docs/images/panel.png" alt="提示词优化面板" width="720">

输入框下方的四个控件（含「恢复原文」出现前的常态）：

<img src="docs/images/composer-buttons.png" alt="输入框下方的四个控件：启动优化、改写篇幅、无限 token、改写提示词" width="720">

## 工具

| 工具 | 作用 |
|---|---|
| `prompt_current` | 读当前（agent 或全局）组装好的系统提示词：分段清单 + 全文 + 运行期上下文 |
| `prompt_seed` | 任务描述（+ 真实「原稿 → 改后」对照）→ 种子提示词 + 评测用例，默认接进闭环 |
| `prompt_optimize` | 在评测集上跑「候选 → 打分 → 批评 → 重写」闭环，产出最优提示词与报告 |
| `prompt_score` | 只评测不改写，用于 A/B 对比与回归复核 |

## 输入框按钮

三处 UI：

| 位置 | 槽位 | 注册参数 |
|---|---|---|
| 输入框下方一行 | `conversation.composer.dock`（list） | `id: prompt-optimizer`、`order: -10` |
| 左侧栏图标 | `sidebar.panellist`（list） | `id: prompt-optimizer`、`order: 100`、`label: 提示词优化` |
| 主区面板 | `main`（keyed） | `key: prompt-optimizer`（与侧栏 id 配对） |

侧栏图标与主区面板靠 id/key 配对，点图标即打开面板；面板里是开关、改写提示词编辑、工具清单与产物说明。设置状态用一份模块级 store + `useSyncExternalStore` 共享，页面与输入框按钮不会显示不一致。

| 控件 | 行为 |
|---|---|
| 启动优化 | 用改写指令把草稿改写成可执行指令，成功后整体替换草稿 |
| 恢复原文 | 回到最初那份草稿 |
| 改写篇幅：紧凑/展开 | 只影响「启动优化」把草稿改写成指令这一步：展开时不限篇幅（8192），评测长度惩罚归零 |
| 无限 token：开/关 | 影响 agent 正常回答：系统提示词里声明「输出预算不是限制」，完整性优先 |
| 改写提示词 | 编辑并保存驱动改写的系统提示词 |

状态机三态，按 `sessionId` 隔离：

| 状态 | 主按钮 | 恢复按钮 | 草稿 |
|---|---|---|---|
| `idle` | 可点（空草稿禁用） | 不显示 | 可编辑 |
| `busy` | 禁用 | 不显示 | 只读 |
| `applied` | 可点 | 显示 | 可编辑并跟踪 |

转移规则：`start` 保留已有恢复点；`success` 写入 `{original, applied}`；`failure` 回到失败前状态且不写草稿；`restore` / `sent` 清空恢复点。恢复点只在首次替换时写入，二次优化不覆盖 `original`。

草稿含 `@文件` / `@命令` 时按钮禁用：`setDraft` 会清掉引用 chip。

## 安装

```bash
cd "<DeepSeek Harness 安装目录>/resources/runtime/cli"
./bin/dsh.cmd plugin --profile desktop add 'file:<本仓库绝对路径>'
```

然后在 `$DSH_HOME/profiles/<profile>/cordis.patch.yml` 追加：

```yaml
- insert:
    - id: prompt-optimizer
      name: dsh-prompt-optimizer
      config: {}
```

重启 DSH。改源码后需 `remove` 再 `add`：pnpm 对已安装的包报告 "Already up to date" 时不刷新文件。

## 装到别人的机器上

前提：对方已经装好 DeepSeek Harness（本插件是 DSH 插件，独立运行不了）。仓库公开，不需要授权。

```bash
cd "<对方的 DSH 安装目录>/resources/runtime/cli"

# 方式一：git 依赖（对方 git 能正常连 github 时用这个）
./bin/dsh.cmd plugin --profile desktop add 'github:Oneone12345/dsh-prompt-optimizer'

# 方式二：tarball 地址（git 的 TLS/代理有问题时用这个，实测可用）
./bin/dsh.cmd plugin --profile desktop add 'https://codeload.github.com/Oneone12345/dsh-prompt-optimizer/tar.gz/refs/heads/main'
```

装完**要重启 DSH**。只刷新页面会出现「新 UI + 旧宿主」。

挂载方式取决于 DSH 版本：

| DSH 版本 | 是否需要手写挂载 |
|---|---|
| 0.3.0+ | 不需要。`dsh plugin add` 会把包登记进 `package.json` 的 `dsh.profile.bundles`，由本包的 bundle patch 自动插入条目 |
| 0.2.x | 需要在 `$DSH_HOME/profiles/<profile>/cordis.patch.yml` 追加 `insert` 段 |

0.2.x 的写法：

```yaml
- insert:
    - id: prompt-optimizer
      name: dsh-prompt-optimizer
      config: {}
```

**别在 0.3.0+ 上手动加这段**：条目会被挂两次（bundles 一次、手写一次），同一个 id 重复插入。

验证：侧栏出现「提示词优化」图标，输入框下方出现 `启动优化` / `改写篇幅` / `无限 token` / `改写提示词`。少了哪个就说明版本不匹配，先确认进程启动时间晚于安装时间。

## 加进 Discover（插件市场索引）

DSH 的「发现」页读的是**索引 JSON**，没有「提交到官方」这个入口。仓库里带了一份符合官方格式 1 的索引：`market/index.json`，已用 `@deepseek-ai/dsh-plugin-market-index` 的真实校验器验过，安装 spec 固定到提交：

```text
git+https://github.com/Oneone12345/dsh-prompt-optimizer.git#6d3f52c3b63ecb97a40ddca0b04c7b4aa1af2d1e
```

在「发现」页把下面这个地址加成索引源，插件会以「提示词优化」出现，点安装走的就是上面那条 spec：

```text
https://raw.githubusercontent.com/Oneone12345/dsh-prompt-optimizer/main/market/index.json
```

部分网络会屏蔽 `raw.githubusercontent.com`，拉不到时换 jsDelivr 镜像：

```text
https://cdn.jsdelivr.net/gh/Oneone12345/dsh-prompt-optimizer@main/market/index.json
```

索引只是浏览入口；如果两条都拉不到，直接用上面的 `dsh plugin add` 安装，功能完全一样。

- `engines.dsh` 写的是 `>=0.2.2-rc.5 || >=0.3.0-rc.1`：semver 的 `>=0.2.2` **匹配不到** `0.3.0-rc.1` 这类预发布版本，写成单边范围会让 0.3 的用户看到「不兼容」。
- 索引里的版本固定到提交，所以升级本插件要重新生成索引（改 `commit` 与 `publishTimestamp`）。`market/sources.txt` 是官方生成器的输入列表，有 tag 后可以直接重跑生成器。

## 用法

冷启动（从任务造出 prompt 与用例，再让闭环去改）：

```jsonc
{
  "tool": "prompt_seed",
  "args": {
    "task": "把用户的中文技术问题答成给新手的解释：先给结论，再给理由，不超过 200 字，不堆术语。",
    "pairs": [
      {
        "draft": "解释一下 CAP。",
        "improved": "先用一句话说清 CAP 是什么，再说明为什么三者不可同时满足，最后给一个取舍例子；不超过 200 字。",
        "why": "原来的说法没有输出契约，模型会自由发挥"
      }
    ],
    "cases": 3,
    "optimize": true
  }
}
```

已有 prompt 与评测集时直接跑闭环：

```jsonc
{
  "tool": "prompt_optimize",
  "args": {
    "task": "把句子改写成 Markdown 无序列表，每条一行，不加序号。",
    "prompt": "把用户给的句子改写成列表。",
    "cases": [{ "input": "苹果。香蕉。梨。", "expect": "- 苹果\n- 香蕉\n- 梨" }],
    "rounds": 3
  }
}
```

只对比、不改写：

```jsonc
{
  "tool": "prompt_score",
  "args": {
    "task": "同上",
    "prompts": ["改成列表。", "把每句话拆成 Markdown 无序列表的一行，前缀 `- `，不要序号。"],
    "casesFile": "./cases.jsonl"
  }
}
```

`casesFile` 接受 JSON 数组或 JSONL。`source: "current"` 让 `prompt_optimize` 以当前系统提示词为基线。

## 配置

优先级：内置默认 < `$DSH_HOME/prompt-optimizer.json` < `cordis.patch.yml` 行内 `config`。

| 字段 | 默认 | 含义 |
|---|---|---|
| `provider` / `model` | `deepseek-account` / `deepseek-flash` | 目标模型 |
| `judgeProvider` / `judgeModel` | 同目标模型 | 判定模型 |
| `rounds` | `3` | 迭代轮数（1–12） |
| `candidates` | `3` | 每轮候选数（1–8） |
| `concurrency` | `3` | 并发调用数（1–16） |
| `maxCalls` | `120` | 单次工具调用的调用上限 |
| `lengthPenalty` | `0.3` | 每 1000 字符扣的分数（0–10 制） |
| `temperature` | `0.7` | 候选生成温度 |
| `maxTokens` | `1600` | 单次生成输出上限 |
| `outDir` | `''` | 产物目录，空为 `<cwd>/.dsh-prompt-optimizer` |
| `rewritePrompt` | 内置改写指令 | 输入框按钮使用的系统提示词 |
| `unlimitedTokens` | `false` | 改写篇幅展开（只管「启动优化」） |
| `generationQualityMode` | `false` | 界面上的「无限 token」：给 agent 的系统提示词段 |

`rewritePrompt` / `unlimitedTokens` / `generationQualityMode` 由界面写入 `$DSH_HOME/prompt-optimizer.json`，原子写，只覆盖这三个键。

## 端点

| 端点 | 说明 |
|---|---|
| `POST /dsh-prompt-optimizer/optimize` | `{ text, prompt?, unlimitedTokens?, provider?, model? }` → `{ ok, text, ms, maxTokens, sourceChars, calls, repaired }` |
| `GET /dsh-prompt-optimizer/settings` | 当前设置 + 默认值 + 长度上限 + `features`（可写字段清单） |
| `PUT /dsh-prompt-optimizer/settings` | 接受 `{ rewritePrompt?, unlimitedTokens?, generationQualityMode? }` |
| `GET /dsh-prompt-optimizer/runs` | 历史运行列表（`?limit=`）；`?name=` 取单次详情（索引 + 报告 + 最优提示词） |

状态码：`400` 参数或 JSON 非法、空草稿、超长；`413` 请求体过大；`422` 改写丢占位符（`PLACEHOLDER_LOST`）、输出被截断（`OUTPUT_TRUNCATED`）、只产出推理（`REASONING_ONLY`）、真空输出（`EMPTY_RESULT`）；`502` 模型失败；`503` 未挂载 llm。响应体带稳定的 `code`，客户端按 code 分支。

`features` 是给浏览器半身的能力清单：页面刷新会加载新的 `client.js`，而宿主只有重启才换代码，客户端据此决定渲染哪些开关，避免旧宿主上出现「点了才报错」的按钮。

改写类调用的推理档位取适配器播报的**最低档**（DeepSeek 为 `off`）：正文才是有用产出，思考只吃预算。被 `maxTokens` 截断时自动扩预算重试一次，仍失败才返回 `OUTPUT_TRUNCATED`。

## 产物

`<outDir>/` 或 `<cwd>/.dsh-prompt-optimizer/<时间戳>[-seed]/`：

| 文件 | 内容 |
|---|---|
| `seed.md` | 种子提示词（`prompt_seed`） |
| `cases.jsonl` | 评测用例（`prompt_seed`） |
| `best.md` | 最优提示词 |
| `baseline.md` | 基线提示词 |
| `report.md` | 结论、逐轮候选、逐例对比、最优全文、diff |
| `diff.txt` | 行级 diff |
| `rounds.jsonl` | 每轮每候选的分数与逐例理由 |
| `run.json` | 机器可读索引：任务、基线/最优分数、轮数、调用数、用例数 |

## 历史与回归基线

每次运行都会在产物目录写一份 `run.json`，面板里的「最近优化」据此列出历史：时间、基线→最优、任务摘要；点开可看报告并一键复制最优提示词。没有索引的旧目录按 `best.md` 的时间兜底显示，不会被丢掉。

**回归基线**（`regression: true`，默认开）：同一任务 + **同一批评测用例**的最优结果会存到 `$DSH_HOME/prompt-optimizer-baselines.json`。下次运行先在**当前用例**上重跑旧最优，得到可比分数，再与本次最优对照：

- 高于基线 → 正常采纳，基线更新
- 持平 → 「没有实质改进」
- 低于基线 → 报告与摘要标 `⛔ 不如回归基线，建议保留旧版本`，不静默采纳

基线键取「任务描述 + 排序后的用例输入」的哈希：换了用例就不比，避免拿两把尺子量。

## 约定（代码即规格）

这些约定不只在文档里，每一条都有对应实现与测试：

| 约定 | 实现 | 测试 |
|---|---|---|
| 总分 = 平均分 − 长度惩罚，质量优先时惩罚为 0 | `scoreOf()` · `lib/bench.js` | `tests/contracts.test.mjs` |
| 占位符写法 `[a-z][a-z0-9_]*`，改写不得丢失 | `extractPlaceholders()` / `missingPlaceholders()` · `lib/placeholders.js` | `tests/contracts.test.mjs` |
| 输入框改写丢占位符时补救一次，仍丢则报 `PLACEHOLDER_LOST` | `rewriteDraft()` · `lib/rewrite.js` | `tests/placeholders.test.mjs` |
| 候选生成阶段丢占位符的候选直接丢弃 | `optimizePrompt()` · `lib/optimize.js` | `tests/placeholders.test.mjs` |
| 恢复点只在首次替换写入，二次优化不覆盖 | `reduceComposer()` / `originalFor()` · `client.js` | `tests/client-bundle.test.mjs` |
| 优化后手改草稿需二次确认 | `needsConfirm()` · `client.js` | `tests/client-bundle.test.mjs` |
| 种子只校验结构，不判质量；解析失败只修一次格式 | `parseSeed()` / `generateSeed()` · `lib/seed.js` | `tests/seed.test.mjs` |
| 设置写入只覆盖指定键，不碰手写配置 | `applySettingsPatch()` · `lib/client-routes.js` | `tests/client-routes.test.mjs` |
| 生成质量段：关闭时求值为空串、以 order 400 进系统提示词 | `registerGenerationQualitySection()` · `lib/generation-quality.js` | `tests/generation-quality.test.mjs` |
| 历史列表只读、目录名白名单校验，拒绝 `..` 与路径分隔符 | `safeRunName()` / `listRuns()` · `lib/runs.js` | `tests/runs.test.mjs` |
| 基线只保留更高分；键 = 任务 + 排序后用例输入 | `saveBaseline()` / `baselineKey()` · `lib/baselines.js` | `tests/runs.test.mjs` |

模块划分与数据流见 [`docs/architecture.md`](docs/architecture.md)。

## 局限

- 长度用字符数计，不做 token 计数；中英混排时长度惩罚的强度不一致。
- 判定模型有噪声：同一候选两次打分可能差 0.3–0.8。要稳定就加 `expect` 走规则判定。
- 评测集少于 5 条时结论不可信，容易拟合噪声。
- `prompt_seed` 的质量取决于 `pairs`；没有对照时规则由模型从任务推断。
- 界面上的「无限 token」是**提示词层面**的取向，不改模型的实际输出上限；真正的输出 cap 由模型/适配器决定，触顶时 DSH 会显示琥珀色警告。该开关只管对话生成，与「改写篇幅」互不影响。
- 评测的目标模型调用使用适配器默认推理档位（贴近线上行为），所以复杂用例可能被推理吃掉输出预算；这类用例会带「调用失败：…截断…」的理由，不会被静默计成 0 分。
- 输入框按钮已在真实页面渲染并成功发出改写请求；「恢复原文 / 二次确认 / 设置弹层」三条交互路径尚未在真实页面里逐个复核。

## 开发

```bash
node --test tests/*.test.mjs
```

测试用假 `ctx`（假 `llm.stream`、假 `slots`、假 req/res）跑完整链路，不需要网络与 DSH 进程。

## 卸载

```bash
cd "<安装目录>/resources/runtime/cli"
./bin/dsh.cmd plugin --profile desktop remove dsh-prompt-optimizer
```

再删除 `cordis.patch.yml` 里对应的 `insert` 段。

## 许可

MIT。
