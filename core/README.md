# core：分析核心与命令行

skill 和 dsh 插件共用的部分。它把一次运行转成统一的运行记录，在上面做污染检测、来源追踪和消融，最后写出 Markdown 报告。

设计思路见 [docs/DESIGN.md](../docs/DESIGN.md)，验证数字和已知问题见 [docs/STATUS.md](../docs/STATUS.md)。

## 安装

Node 24 或更高。没有构建步骤，直接运行 `.ts`。

```bash
npm install
npm test        # 10 个回归测试，不调模型
```

## 命令

### 诊断

```bash
node src/cli.ts <trajectory.jsonl> [--out <目录>] [--no-judge]
```

- 报告写到 `<目录>/report.md`，默认目录是 `out/report`。同名旧文件会被覆盖。
- 进度写到标准错误，每完成一个环节一行：`[12/46] s12 …`。
- 结束时标准输出两行：摘要和报告路径。

| 退出码 | 含义 |
|---|---|
| 0 | 正常 |
| 1 | 没有开始：文件不对、接口不可用。原因在标准错误 |
| 3 | 部分环节检测失败。报告仍然写出，失败的环节列在「没有检查的」一节 |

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

比的是「出症状的输出占比」。D 组比 B 组低 50 个点以上、U 组没有同样下降，才算确认。B 组本身不到 50% 时判为无法判断。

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
| `TRACER_FINE` | 开 | 素材区超过 800 字的段再按段落切细。设 `0` 关掉 |
| `TRACER_ARG_STEPS` | `agent.actorWrite` | 哪些步骤没有请求体、要按入参转成环节，逗号分隔 |

前两个都没配时自动退回本地检测。密钥只从环境变量读，工具不会去别处找。

## 输入格式

目前只有一个采集器，读 `role-action-agent` 的 `trajectory.jsonl`：每行一个 JSON 事件。

| 事件 | 用到的字段 | 用途 |
|---|---|---|
| `request-payload` | `operationId`、`requestIndex`、`index`、`purpose`、`actorId`、`round`、`sequence`、`input` | 一次模型请求。`input` 是 Anthropic Messages 格式的请求体 |
| `response` | 同上三个配对键、`output.rawText`、`output.toolCalls[].arguments` | 对应的回复 |
| `started` / `finished` | `step`、`spanId`、`input`、`output`、`sequence` | 没有请求体的模型步骤，按入参和出参转成「仅入参」环节 |

请求和回复按 `operationId + requestIndex + index` 配对。不是合法 JSON 的行会跳过并计数。

接入别的格式要写一个采集器，产出 `src/types.ts` 里的 `Run`。分析核心只认这个结构，参考 `src/collect/trajectory.ts`。

## 报告怎么读

报告分五节：结论、各环节概览、嫌疑清单、冗余、没有检查的。

**环节和段**

- 环节是一次模型调用。有请求记录的编号 `s1`、`s2`……，「仅入参」的编号 `a1`……。
- 段是送进这次调用的一段输入，段号形如 `s1.2`。标签写明它在请求里的位置，如 `user[0] › input.items[2]`。

**分数**

0 到 3 分：0 没有，1 有迹象，2 明确存在，3 严重。达到 2 算命中。「输入分」是这段输入像不像污染源，「输出分」是输出有没有对应症状。

**状态**

| 状态 | 含义 | 进结论区 |
|---|---|---|
| 已传染 | 输入段和输出都命中 | 是 |
| 待核实 | 两头都命中，但评审不可靠：规则标了 `suspect_only`（评审缺业务信息），或「仅入参」环节（看不到提示词） | 否 |
| 嫌疑 | 只有输入段命中 | 否 |

**来源**

嫌疑段里的文字最早从哪来。靠原文逐字比对，改写过的内容追不到。

- 「最早由 sN 写出」：某个上游环节的输出里逐字出现过。
- 「外部材料」或「不是任何环节写出的」：没有环节写出过它，后面会写它最早作为输入出现在哪个环节。
- 开头是「证据原句」表示按那一句找到的，是「这段内容」表示按整段内容重合找到的。

来源只说明文字从哪来，不证明较晚环节的症状是较早环节传下来的。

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

`custom.example.yml` 里有一个完整的例子「角色串台」：多角色 agent 里，别的角色的私有信息混进了当前角色的素材。它带着 `suspect_only: true`，因为评审不知道每个角色该知道什么；你能在 `in_source` 里写清知情范围的话，就去掉这一项。

## 代码地图

| 文件 | 职责 |
|---|---|
| `src/types.ts` | 统一运行记录：`Run`、`Stage`、`Segment`、`PollutionRule` |
| `src/collect/trajectory.ts` | 采集器：轨迹文件 → `Run` |
| `src/segment.ts` | 把一条消息切成段，保证切完能逐字还原 |
| `src/rules.ts` | 加载污染定义 |
| `src/detect.ts` | 一个环节的完整检测，产出嫌疑清单 |
| `src/judge.ts` | 模型评审：批量扫描输入段、对照评审输出、证据核对 |
| `src/llm.ts` | 模型调用：缓存、并发、重试、用量统计 |
| `src/origin.ts` | 来源追踪 |
| `src/edit.ts` | 按段删改请求体，消融用 |
| `src/ablate.ts`、`src/ablate-cli.ts` | 消融和它的命令行入口 |
| `src/report.ts` | 写诊断报告 |
| `src/cli.ts` | 命令行入口 |
| `src/edges.ts`、`src/provenance.ts`、`src/text.ts` | 原文重合连边、逐行出处、文本度量 |
| `test/core.test.ts` | 回归测试 |
