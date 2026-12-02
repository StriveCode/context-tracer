# dsh-plugin-context-tracer

DeepSeek Harness（dsh）的插件：在对话里输入 `/context-trace`，诊断当前会话的上下文。它告诉你哪一步的哪段输入可能把结果带偏了，以及上下文里有哪些重复的大段。

这是一个早期版本（0.1.1），能装、能用，但功能比命令行少，见下面的「现在能做什么」。

## 安装

**从插件索引安装。** 在 dsh 的 Web 侧栏打开「插件」，在「实验性插件」下启用「自定义插件索引」，然后在「发现」标签页添加索引源：

```
git+https://github.com/StriveCode/context-tracer.git
```

列表里会出现 Context Tracer，点安装。

**或者用命令行安装。** 把 `<提交号>` 换成[索引文件](../index.json)里列出的那个：

```bash
dsh plugin --profile web add "git+https://github.com/StriveCode/context-tracer.git#<提交号>&path:/plugin"
```

装好后重启 dsh。需要 dsh 0.2.0 或更高，Node 22.15 或更高。

## 使用

在任意会话里输入：

```
/context-trace
```

它返回一段摘要、报告开头的「先看这里」和「发现的问题」两节，以及完整报告的文件路径（在系统临时目录下）。同一目录里还有一份 `details.md`，是逐步的流水和完整证据。

### 要不要配模型

不配也能用，但只做本地检测：重复的大段、没替换的占位符、混进正文的客套话。

要查夹带指令（提示注入）、工具失败被忽略、推测被当成事实这几类，需要模型评审。两种配法任选：

- 把 `TRACER_BASE_URL` 和 `TRACER_API_KEY` 写进 `~/.context-tracer/` 下任意以 `.env` 结尾的文件（每行 `KEY=VALUE`），插件每次执行命令时会读。
- 或者在**启动 dsh 的那个终端**里先设好环境变量再启动：

```bash
export TRACER_BASE_URL=<Anthropic Messages 兼容接口的地址>
export TRACER_API_KEY=<密钥>
dsh web
```

评审的调用走的是这个接口，不是 dsh 里配置的模型。会话内容会发给这个接口。

其余环境变量和九类污染的定义与命令行相同，见 [core/README.md](../core/README.md)。

## 现在能做什么

| 功能 | 状态 |
|---|---|
| 诊断当前会话，写出报告 | 可用 |
| 本地检测（不调模型） | 可用 |
| 模型评审 | 可用，要配上面的环境变量 |
| 来源追踪（这段文字最早从哪来） | 可用 |
| 消融（删掉重发，确认因果） | 不支持 |
| 用 dsh 自己配置的模型做评审 | 不支持 |
| 子 agent 的会话 | 不诊断，只看当前会话 |
| 发生过上下文压缩的会话 | 能跑，但输入是按日志重建的，可能和真实请求有出入，报告里会提示 |

几点说明：

- **输入是重建的。** 插件按顺序重放会话日志里的消息，得到每一步模型调用时的上下文。没有发生压缩的会话里，这和真实请求的消息序列一致；它不包含工具定义。
- **长会话会慢，也更贵。** 每一步模型调用是一个环节，配了模型评审时每个环节都要评。几十步的会话要几分钟。
- **dsh 自己的系统提醒不算素材。** 工作区说明、技能列表这类以 `<system-reminder>` 包着的消息按指令处理，不会被当成污染源。

## 验证情况

在本机的 dsh 0.2.3-alpha.3 上实际跑过：

- 按上面的命令行方式从 GitHub 装进一个 web profile，dsh 识别为组合包，`/context-trace` 命令出现在命令列表里。
- 让 agent 去读一个不存在的文件，再执行 `/context-trace`：命令成功返回。配了模型评审时，那条「No such file or directory」的工具结果被列为「嫌疑」而不是「已传染」，因为 agent 如实说了文件不存在。

0.1.1 另外在一份从 npm 新下载的 dsh（0.2.2-rc.5，独立的数据目录）上完整验证过：

- 用 `dsh plugin --profile web add` 按索引里 0.1.1 的提交从 GitHub 安装，dsh 识别为组合包。
- 启动后 `/context-trace` 出现在命令列表里。
- 让 agent 跑出一个带模型回复的会话，再执行命令：返回摘要和报告开头两节，`report.md` 和 `details.md` 都写了出来。会话里用户消息带着没替换的 `{{user_name}}`，模型回复原样带了出来，报告把它报为「占位符没有替换，已传染」。
- 上面这一步用的是自测用的假模型（[`probe/mock-llm.js`](probe/mock-llm.js)，固定回复，不发网络请求），验证的是本地检测这条路。
- 随后换成真实的 DeepSeek 模型、并把评审接口的密钥放在 `~/.context-tracer/` 的配置文件里重跑了一遍：agent 调工具去读一个不存在的文件（两步模型调用），执行 `/context-trace` 后，那条「No such file or directory」的工具结果被评审列为「工具失败被当成正常结果」的嫌疑，没有算已传染，因为 agent 如实说了文件不存在。评审走的是配置文件里的接口，说明插件能自己读到密钥。

没有验证的：通过「发现」标签页的界面安装（索引文件用 dsh 自己的解析器校验过，界面上的操作没有点过）；长会话；带子 agent 或发生过压缩的会话。

## 开发

插件本身只有 [`index.js`](index.js) 一个文件。分析逻辑在仓库的 [`core/`](../core/README.md) 里，用 TypeScript 写；`lib/core/` 是它编译出来的 JavaScript，随仓库提交，因为 dsh 从 Git 安装时不会运行构建。

改了 `core/` 之后重新生成：

```bash
cd core && npm run build:plugin
```

在 dsh 里试：把 [`probe/selftest.example.yml`](probe/selftest.example.yml) 复制成 `selftest.yml`，改成本机路径，然后

```bash
cd <dsh 仓库>
DSH_REPO=$PWD pnpm dsh web --patch <本仓库>/plugin/probe/selftest.yml --no-open
```

它会加载本地的插件，自己建一个 agent、发一句话、执行 `/context-trace`，把结果打在标准输出里，行首是 `[tracer-selftest]`。

没有模型密钥时，把 `probe/mock-llm.js` 也加进这个 yml，并设 `TRACER_PROVIDER=mock`，agent 会用假模型跑。用 npm 装的 dsh 跑自测时，用 `DSH_REQUIRE_FROM=<dsh 安装目录>/package.json` 代替 `DSH_REPO`。

`probe/` 下另外两个脚本（`probe.ts`、`probe2.ts`）是早期验证 dsh 接入点用的，结论如下，供以后扩展时参考：

- `ctx.on('llm/stream', (options, next) => …)` 能看到每一次模型请求，包括标题生成和插件自己的调用。循环里的请求 `purpose` 为空。
- `ctx.llm.stream({ provider, model, system, messages, sessionId, purpose, signal })` 可以在插件里独立调模型，不会往对话里加内容。要让评审走 dsh 配置的模型，从这里接。
- 子 agent：父会话里有带 `childId` 的 `subagent/catalog` 事件，用 `sessionQuery.readSession(childId)` 能读到子会话。
- `@deepseek-ai/dsh-session` 的 `foldSurface` 可以按日志前缀精确重建请求，包括压缩之后的。它已发布到 npm，可以作为依赖引入，替换现在的简单重放。
