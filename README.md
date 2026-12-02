# context-tracer

多环节 agent 的结果不对劲时，定位是哪个环节、哪一段输入把它带偏的。

它回答三个问题：

- **哪里开始错的**：最早出现症状的环节，以及该环节里像污染源的输入段。
- **这段脏输入从哪来**：是某个上游环节写出来的，还是外部带进来的材料。
- **是不是它导致的**：把那一段删掉重发，看症状是否消失（消融）。

另外会列出同一环节里重复的大段输入。

## 仓库结构

两个交付模块，共用一个分析核心。

| 目录 | 是什么 | 状态 |
|---|---|---|
| [`skill/`](skill/README.md) | 通用 skill：让任何能跑命令的 agent 诊断一份运行轨迹 | 可用 |
| [`plugin/`](plugin/README.md) | dsh（DeepSeek Harness）插件：在 dsh 里对当前 Session 做同样的诊断 | 只有探针，功能未实现 |
| [`core/`](core/README.md) | 两个模块共用的分析核心和命令行 | 可用 |
| [`docs/`](docs/) | [设计](docs/DESIGN.md)、[现状与已知问题](docs/STATUS.md) | |

## 快速开始

需要 Node 24 或更高（直接运行 TypeScript，没有构建步骤）。

```bash
cd core && npm install

# 模型评审需要一个 Anthropic Messages 兼容的接口
export TRACER_BASE_URL=<接口地址>
export TRACER_API_KEY=<密钥>

# 诊断一份轨迹，报告写到 out/report/report.md
node src/cli.ts <trajectory.jsonl> --out out/report

# 确认报告里某一处是不是病因
node src/cli.ts ablate <trajectory.jsonl> --segment s1.2 --rule instruction-conflict --out out/report
```

不配模型接口时加 `--no-judge`，只做本地检测。这时只有冗余检查有用，污染基本查不出来。

目前支持的输入只有一种轨迹格式，见 [core/README.md](core/README.md#输入格式)。

## 能查什么

内置五类污染，定义在 [`core/pollutions/builtin.yml`](core/pollutions/builtin.yml)：

| id | 名称 | 含义 |
|---|---|---|
| `ai-tone` | AI 味文风 | 输入带模型腔，下游当成范文模仿 |
| `instruction-conflict` | 指令冲突 | 素材里夹着指令，和核心指令抢优先级 |
| `example-leak` | 示例照抄 | 示例里的具体内容被搬进输出 |
| `unverified-upstream` | 上游结论未验证 | 上游的推测被下游当成事实 |
| `meta-residue` | 元话语与格式残留 | 「好的，以下是……」之类混进正文 |

内置定义只覆盖跨业务通用的情况。依赖业务知识才能判断的污染不内置，例如多角色 agent 的「角色串台」（要知道每个角色该知道什么），模板里给了它的写法。业务专属的污染写在 `core/pollutions/custom.yml`，同 id 覆盖内置，写法见 [core/README.md](core/README.md#写业务自己的污染定义)。

## 先看这几条限制

完整说明在 [docs/STATUS.md](docs/STATUS.md)。

- **报告里的「已传染」是相关性，会有误报。** 工具不了解业务，分不清「按设计应有」和「被带偏」。在三份真实运行上，结论区有 1 到 7 条，多数要人工排除。只有消融给出「确认」才能说某段是原因。
- **花费不小。** 一次诊断约 150 到 330 次模型调用、100 万左右输入 token；一次消融另加 60 次调用。
- **两次诊断的结果不完全相同。** 判定线附近的段会在命中与不命中之间摇摆。
- **轨迹内容会发给你配置的模型接口。** 轨迹里有不能外传的内容时，只能配内部接口。

## 开发

```bash
cd core && npm test   # 不调模型，几秒跑完
```
