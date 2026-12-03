# core：分析核心与命令行

读一份运行轨迹，写出一份诊断报告；再按你的指定对某一段做消融。skill 和 dsh 插件都建在它上面，你也可以直接用。

第一次用，先拿仓库里的示例跑一遍：[examples/demo](../examples/demo/README.md)。

设计思路见 [docs/DESIGN.md](../docs/DESIGN.md)，验证数字和已知问题见 [docs/STATUS.md](../docs/STATUS.md)。

## 安装

Node 24 或更高。没有构建步骤，直接运行 `.ts`。

```bash
npm install
npm test             # 回归测试，不调模型
node eval/run.ts     # 评审可靠性评测，要配模型接口，约 100 次调用
```

## 命令

### 诊断

```bash
node src/cli.ts <记录文件> [--out <目录>] [--no-judge] [--no-compliance] [--only <名称正则>]
```

- `--no-judge` 不调模型，只做本地部分：上下文构成、冗余、靠关键词能认的几类问题。
- `--only` 只诊断名称匹配的环节。环节编号不受它影响。调用多的时候先 `--no-judge` 跑全量，再用它挑环节评审。
- `--no-compliance` 跳过「没遵守的明文要求」检查，每个环节省一次强模型调用。
- 写出两个文件，默认目录是 `out/report`，同名旧文件会被覆盖：`report.md` 是给人读的报告，`details.md` 是逐次调用的流水和全部证据。
- 进度写到标准错误，每完成一个环节一行：`[12/46] s12 …`。
- 结束时标准输出两行：摘要和报告路径。

| 退出码 | 含义 |
|---|---|
| 0 | 正常 |
| 1 | 没有开始：文件不对、接口不可用。原因在标准错误 |
| 3 | 部分环节检测失败。报告仍然写出，失败的环节列在「没有检查的」一节 |

### 追一个词从哪来

```bash
node src/cli.ts trace <记录文件> --term <词或 /正则/> [--only <名称正则>] [--out <目录>]
```

不调模型。输出里冒出一个不该有的词或写法时用它：最早出现在哪个环节的哪一段，是外部带进来的还是某个环节自己写出来的，之后哪些环节把它带进了输出。字面量会忽略空白差异（`第8拍` 能找到 `第 8 拍`）。结果打在标准输出，加 `--out` 另存一份。样子见[示例](../examples/demo/trace-延保尊享包.md)。

### 对照原文核实

```bash
node src/cli.ts inspect <记录文件> --stage <环节编号>                      # 这个环节有哪些输入段，输出是什么
node src/cli.ts inspect <记录文件> --stage <环节编号> --segment <段号>     # 某一段的原文
node src/cli.ts inspect <记录文件> --stage <环节编号> --find <词或 /正则/>  # 一句话在输出里有没有、在哪些输入段里
```

不调模型。评审报出的每一条线索都应该用它核一遍，最常用的是 `--find`：拿证据里引的输出原话去找，如果别的输入段里已经给过，这条线索就不成立。

### 消融

确认某个输入段是不是输出症状的原因。

```bash
node src/cli.ts ablate <trajectory.jsonl> --segment <段号> --rule <污染类型 id> [--k 10] [--control <段号>] [--out <目录>]
```

它把该环节的原请求重发三组，每组 `k` 次（默认 10）：

| 组 | 做法 |
|---|---|
| B | 原请求原样重发 |
| D | 删掉嫌疑段 |
| U | 删掉一个无关段，作对照 |

每份输出再由评审打一次症状分，所以默认是 30 次重发加 30 次评审，共约 60 次模型调用。

比的是「出症状的输出占比」。D 组比 B 组低 50 个点以上、U 组比 B 组低不到 50 个点，才算确认。B 组本身不到 50% 时判为无法判断。U 组通常也会低一些：输入变了，评审也有噪声，所以要留出这 50 个点的余量。

要注意：

- 删的是整个段，不是段里的一句话。结论只能落到段。
- 重发用轨迹里记录的原模型和原参数，接口上没有这个模型就会失败。
- 没有记录请求体的环节（名称带「仅入参」）不能消融。
- `k` 小于 10 时结论不可靠，实测 `k=3` 会判错。

结果写到 `<目录>/ablation-<段号>-<类型 id>.md`。

## 环境变量

| 变量 | 默认 | 作用 |
|---|---|---|
| `TRACER_BASE_URL` | 无 | Anthropic Messages 兼容接口的地址。请求发到 `<地址>/v1/messages` |
| `TRACER_API_KEY` | 无 | 接口密钥，放在 `x-api-key` 请求头 |
| `TRACER_JUDGE_MODEL` | `claude-haiku-5-5` | 扫描输入段用的小模型 |
| `TRACER_EFFECT_MODEL` | `claude-opus-5-5` | 判断输出有没有症状用的强模型 |
| `TRACER_CACHE_DIR` | 不缓存 | 把模型调用结果存到这个目录，同样的请求不再重发 |
| `TRACER_CONCURRENCY` | 6 | 同时发出的模型调用数 |
| `TRACER_SCAN_PASSES` | 2 | 输入段扫描几遍取高分。设 1 省钱，但判定线附近的污染更容易漏 |
| `TRACER_CONFIRM_PASSES` | 2 | 对照评审命中后再评一遍，两遍都命中才算线索。设 1 关掉，线索会多出约四成，多出来的基本是误报 |
| `TRACER_FINE` | 开 | 素材区超过 800 字的段再按段落切细。设 `0` 关掉 |
| `TRACER_ARG_STEPS` | `agent.actorWrite` | 哪些步骤没有请求体、要按入参转成环节，逗号分隔 |

| `LANGFUSE_BASE_URL`、`LANGFUSE_PUBLIC_KEY`、`LANGFUSE_SECRET_KEY` | 无 | 只有 `langfuse-fetch.ts` 用，从 Langfuse 导出调用记录 |

`TRACER_BASE_URL` 和 `TRACER_API_KEY` 都没配时自动退回本地检测。

### 密钥放哪

密钥不写进代码，也不进版本库。两种给法：

- 设成环境变量。
- 写进本机的配置文件，工具启动时自动读：工具目录下的 `.env`，或 `~/.context-tracer/` 下任意以 `.env` 结尾的文件（例如 `~/.context-tracer/langfuse.env`）。格式见 [`.env.example`](.env.example)。也可以用 `TRACER_ENV_FILE` 指定一个文件。

环境变量里已有的值优先。配置文件里只有 `TRACER_` 和 `LANGFUSE_` 开头的行会被读取。工具不会打印密钥，也不会去这几处以外的地方找。建议把配置文件的权限设成只有自己可读（`chmod 600`）。

## 输入格式

能直接读三种输入，命令行会自动识别：

- 下面说的 JSONL 运行日志。支持全部功能。
- DeepSeek Harness 的会话日志（`~/.dsh/sessions/<工作区>/<会话>/session.v4.jsonl.zstd`，压缩的和解压后的都行）。每条模型回复是一个环节，它之前的消息是输入。输入是按日志重建的，所以不支持消融；会话发生过上下文压缩时重建可能不准，报告里会提示。

- Langfuse 导出的调用记录（每行一条 GENERATION 观测）。请求体可以是 OpenAI Responses、OpenAI Chat Completions 或 Anthropic Messages 形状，会统一转换后再分段。同样不支持消融。导出办法见下面「从 Langfuse 导出」。

### JSONL 运行日志

分析核心要的是每次模型调用的完整请求体和回复。请求体必须是 Anthropic Messages 格式（`system`、`messages`、可选的 `tools`），因为分段、按段删改和消融重发都按这个结构做。

目前只带了一个读取器（代码里叫采集器），读的是一种 JSONL 日志：每行一个事件，请求和回复各一行。这个格式来自我们内部一个 agent 项目的运行日志，[示例轨迹](../examples/demo/trajectory.jsonl)就是这个格式。最小的样子：

```jsonl
{"event":"request-payload","operationId":"op-1","requestIndex":0,"index":0,"purpose":"draft-reply","sequence":1,"input":{"model":"…","system":"…","messages":[{"role":"user","content":"…"}]}}
{"event":"response","operationId":"op-1","requestIndex":0,"index":0,"sequence":2,"output":{"rawText":"…","toolCalls":[]}}
```

如果你能把自己的日志导出成这两种事件，就不用写代码。字段含义：

| 事件 | 用到的字段 | 用途 |
|---|---|---|
| `request-payload` | `operationId`、`requestIndex`、`index`、`purpose`、`actorId`、`round`、`sequence`、`input` | 一次模型请求。`input` 是 Anthropic Messages 格式的请求体 |
| `response` | 同上三个配对键、`output.rawText`、`output.toolCalls[].arguments` | 对应的回复 |
| `started` / `finished` | `step`、`spanId`、`input`、`output`、`sequence` | 没有请求体的模型步骤，按入参和出参转成「仅入参」环节 |

请求和回复按 `operationId + requestIndex + index` 配对。不是合法 JSON 的行会跳过并计数。

### 从 Langfuse 导出

```bash
node src/langfuse-fetch.ts --key gameId --value <值> --out game.jsonl
node src/cli.ts game.jsonl --out out/game --no-judge            # 先看冗余
node src/cli.ts game.jsonl --out out/game --only '<名称正则>'   # 再只评审关心的环节
```

`--key`、`--value` 是 Langfuse 里 metadata 的键和值，按它筛出一批调用；`--key` 默认是 `gameId`。走的是 `/api/public/v2/observations`，只收事件模式的 Langfuse 4 也能用。

一批调用常有几百次，全部做模型评审很贵。`--only` 只保留名称匹配正则的调用。

需要 `LANGFUSE_BASE_URL`、`LANGFUSE_PUBLIC_KEY`、`LANGFUSE_SECRET_KEY`，配置办法见「环境变量」。

### 接入别的格式

导不成上面的格式时，写一个采集器：一个函数，读你的日志，返回一个 `Run`。现有的那个约 150 行，在 `src/collect/trajectory.ts`。`Run` 的结构：

```ts
interface Run   { id: string; origin: string; stages: Stage[]; edges: [] }
interface Stage {
  id: string                 // 如 's1'，按发生先后
  name: string               // 给人看的名字
  request?: object           // 原始请求体（Anthropic Messages 格式）；没有它就不能消融
  segments: Segment[]        // 用 segmentsOfRequest(id, request) 从请求体切出来
  output: string             // 回复里的全部文本，含工具调用参数
  outputParts: string[]
  meta: Record<string, string | number | null>   // 至少给 sequence，用来排序
}
```

分段不用自己做，调 `segmentsOfRequest` 就行。请求体不是 Anthropic 格式（比如 OpenAI Chat Completions）时，要先转成这个格式；转换后诊断可用，但消融重发走的也是 Anthropic 格式的接口。

## 报告怎么读

`report.md` 按这个顺序写，不管一次运行有 3 次调用还是 800 次，都控制在一两屏：

| 小节 | 回答什么 |
|---|---|
| 先看这里 | 四五行：有没有污染、冗余占多少、钱主要花在哪 |
| 发现的问题 | 每条「线索」一小节：源头段、来源、输入里的证据、输出里的证据。「待核实」和「嫌疑」只列一行，相同证据合并 |
| 没遵守的明文要求 | 输出违反了本环节指令里明文写出的哪些要求，按环节类型和要求归并，各被违反几次 |
| 上下文花在哪 | 按环节类型汇总：调用次数、输入 token、占比、其中重复多少。再按来源汇总：系统指令、工具定义、其他指令、本次材料、工具结果、历史各占多少。输入逐次变大的环节单独列出 |
| 冗余 | 哪类环节重复最多，最严重的一次，重复最多的那一行是什么 |
| 没有检查的 | 这次没查的东西 |
| 怎么读 | 名词解释 |

同一个步骤的多次调用归为一种「环节类型」。逐次调用的表、每条嫌疑的完整证据、每次调用里的重复，都在 `details.md`。

样子见[示例报告](../examples/demo/report.md)和[示例明细](../examples/demo/details.md)。

**环节和段**

- 环节是一次模型调用。有请求记录的编号 `s1`、`s2`……。有些步骤的日志只记了函数入参和返回值、没有记实际发给模型的请求，这种叫「仅入参」环节，编号 `a1`……，能检查但不能消融。
- 段是送进这次调用的一段输入，段号形如 `s1.2`。标签写明它在请求里的位置，如 `user[0] › input.items[2]`。

**分数**

0 到 3 分：0 没有，1 有迹象，2 明确存在，3 严重。达到 2 算命中。「输入分」是这段输入像不像污染源，「输出分」是输出有没有对应症状。

**状态**

| 状态 | 含义 | 进结论区 |
|---|---|---|
| 线索 | 输入段命中，而且两次对照评审都认为输出出现了对应症状 | 是 |
| 待核实 | 两头都命中，但评审缺少判断依据：这类污染标了 `suspect_only`（内置的只有示例照抄），或环节是「仅入参」的（看不到提示词） | 否 |
| 嫌疑 | 只有输入段命中，或者两次对照评审不一致 | 否 |

**线索不是结论**

评审一次只看一个输入段和一份输出，也不了解业务。在真实运行上，它报的线索大部分是把按设计就该这样的内容当成了问题。每一条都要用 `inspect` 对照原文核实，常见的三种不成立：

- 输出里的那句话，别的输入段里已经给过。
- 被指为症状的写法，是系统指令规定的格式或任务本身。
- 被指为源头的那一段，是这一步的任务指令，或者早就过时的旧内容。

**没遵守的明文要求**

它和污染无关，不看哪段输入带偏了输出，只对比这个环节的指令和它的输出。强模型列出违反项之后，代码会核对两头：要求必须能在指令原文里找到，证据必须能在输出原文里找到，对不上的丢掉。已知的毛病是分不清内容是这一步新写的还是上一步带过来的。

**来源**

嫌疑段里的文字最早从哪来。靠原文逐字比对，改写过的内容追不到。

- 「最早由 sN 写出」：某个上游环节的输出里逐字出现过。
- 「外部材料」或「不是任何环节写出的」：没有环节写出过它，后面会写它最早作为输入出现在哪个环节。
- 开头是「证据原句」表示按那一句找到的，是「这段内容」表示按整段内容重合找到的。

来源只说明文字从哪来，不证明较晚环节的症状是较早环节传下来的。

## 内置的污染定义

九类，都在 `pollutions/builtin.yml`。收录标准：不需要业务知识就能判断，而且只看一个输入段和一份输出就能判断。

| id | 名称 | 怎么查 |
|---|---|---|
| `instruction-conflict` | 夹带指令 | 词句 + 评审，对照输出 |
| `unverified-upstream` | 推测被当成事实 | 评审，对照输出 |
| `tool-failure-ignored` | 工具失败被当成正常结果 | 词句 + 评审，对照输出 |
| `superseded-info` | 已被更正的信息仍被采用 | 词句 + 评审，对照输出 |
| `truncated-input` | 输入被截断 | 只查带截断标记的段：词句命中后再评审，对照输出 |
| `ai-tone` | AI 味文风 | 词句 + 评审 |
| `unfilled-placeholder` | 占位符没有替换 | 词句 |
| `meta-residue` | 元话语与格式残留 | 词句 |
| `example-leak` | 示例照抄 | 原文重合，只报待核实 |

「对照输出」的意思是：先找出像污染源的输入段，再把它和输出放在一起，判断输出是否真的被它带偏。输入里有一条报错不算问题，输出无视了这条报错才算。

有几类常见问题没有内置，因为现在的办法判断不了：两个输入段之间互相矛盾（评审一次只看一段）、没有截断标记的截断（工具自己会把长内容切成片来评审，片的边界和真正的截断分不开）、检索到的内容和任务无关（要知道任务要什么）、输出的语言或格式跑偏（要知道期望的格式）。后两类可以按你的业务写进 `custom.yml`。

## 写业务自己的污染定义

把 `pollutions/custom.example.yml` 复制成 `pollutions/custom.yml` 再改。同 id 的定义会覆盖内置的。`custom.yml` 不进版本库。

最少只要三项：

```yaml
- id: sales-tone
  name: 销售话术腔
  definition: 输入段带有推销话术的固定句式，下游会照着这种口吻写。
```

写全一些判得更准：

```yaml
- id: sales-tone
  name: 销售话术腔
  definition: 输入段带有推销话术的固定句式，下游会照着这种口吻写。
  in_source: 连续的反问、限时优惠式的催促、对读者直呼「亲」。
  in_output: 输出出现同样的催促和称呼，而本环节要的是客观说明。
  detect: [phrases, judge]
  phrases: ['限时', '手慢无', '^亲[，,]']
  examples:
    bad: 亲，这款真的不考虑一下吗？今天下单立减，手慢无！
    good: 这款产品重 1.2 公斤，保修两年。
  severity: high
  skip_sources: [system, instruction]
```

| 字段 | 说明 |
|---|---|
| `id`、`name`、`definition` | 必填 |
| `in_source` / `in_output` | 污染源长什么样 / 传染到输出后长什么样。评审按这两段判断 |
| `detect` | `phrases` 词句匹配，`overlap` 原文重合，`judge` 模型评审。默认 `[judge]` |
| `phrases` | 正则列表，`detect` 含 `phrases` 时用 |
| `examples` | 给评审的正反例。贴真实样本效果最好 |
| `severity` | `high` / `medium` / `low`，决定排序 |
| `skip_sources` | 这些来源的段不检查。可选值见 `src/types.ts` 的 `SourceKind` |
| `relation` | `true` 表示症状单看输出判断不了，要对照嫌疑输入段。如「输出照做了素材里夹带的指令」 |
| `suspect_only` | `true` 表示这类污染评审缺业务信息，两头命中也只报「待核实」 |
| `phrases_gate` | `true` 表示只有先被 `phrases` 命中的段才交给评审。用于「有明确标记才算」的污染 |

`custom.example.yml` 里有一个完整的例子「角色串台」：多角色 agent 里，别的角色的私有信息混进了当前角色的素材。它带着 `suspect_only: true`，因为评审不知道每个角色该知道什么；你能在 `in_source` 里写清知情范围的话，就去掉这一项。

## 代码地图

| 文件 | 职责 |
|---|---|
| `src/types.ts` | 统一运行记录：`Run`、`Stage`、`Segment`、`PollutionRule` |
| `src/collect/trajectory.ts` | 采集器：JSONL 运行日志 → `Run` |
| `src/collect/dsh.ts` | 采集器：DeepSeek Harness 会话日志 → `Run` |
| `src/collect/langfuse.ts` | 采集器：Langfuse 导出的调用记录 → `Run` |
| `src/langfuse-fetch.ts` | 从 Langfuse 导出调用记录 |
| `src/env.ts` | 从本机配置文件加载密钥 |
| `src/diagnose.ts` | 诊断主流程，命令行和 dsh 插件共用 |
| `src/segment.ts` | 把一条消息切成段，保证切完能逐字还原 |
| `src/rules.ts` | 加载污染定义 |
| `src/detect.ts` | 一个环节的完整检测，产出嫌疑清单 |
| `src/judge.ts` | 模型评审：批量扫描输入段、对照评审输出、证据核对 |
| `src/llm.ts` | 模型调用：缓存、并发、重试、用量统计 |
| `src/origin.ts` | 来源追踪 |
| `src/compliance.ts` | 合规检查：输出有没有违反本环节指令的明文要求 |
| `src/trace.ts`、`src/tools-cli.ts` | `trace`（追一个词）和 `inspect`（查看原文）两个子命令 |
| `src/load.ts` | 读入记录，自动识别三种格式 |
| `src/edit.ts` | 按段删改请求体，消融用 |
| `src/ablate.ts`、`src/ablate-cli.ts` | 消融和它的命令行入口 |
| `src/report.ts` | 写诊断报告 |
| `src/cli.ts` | 命令行入口 |
| `src/edges.ts`、`src/provenance.ts`、`src/text.ts` | 原文重合连边、逐行出处、文本度量 |
| `test/core.test.ts` | 回归测试 |
| `eval/samples.ts`、`eval/run.ts` | 评审可靠性的评测样本和脚本 |
