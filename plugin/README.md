# dsh-plugin-context-tracer

DeepSeek Harness（dsh）的插件：在对话里输入 `/context-trace`，诊断当前会话的上下文。它告诉你：

- **上下文花在哪**：系统指令、工具定义、系统提醒、工具结果、对话历史各占多少，有没有重复带进来的内容。
- **输出有没有照指令做**：系统指令里明文写的要求，模型违反了哪些。
- **哪段输入可能带偏了结果**：比如工具报错了模型却当成成功、文件内容里夹着写给模型的指令。给出的是线索，要对照原文核实。

早期版本（0.2.1）。评审直接用 dsh 当前配置的模型，装上就能用，不需要另配接口。

## 安装

**从插件索引安装。** 在 dsh 的 Web 侧栏打开「插件」，在「实验性插件」下启用「自定义插件索引」，然后在「发现」标签页添加索引源：

```
git+https://github.com/StriveCode/context-tracer.git
```

列表里会出现 Context Tracer，点安装。

**或者用命令行安装。** 把 `<提交号>` 换成[索引文件](../index.json)里最新版本的那个：

```bash
dsh plugin --profile web add "git+https://github.com/StriveCode/context-tracer.git#<提交号>&path:/plugin"
```

装好后重启 dsh。需要 dsh 0.2.0 或更高，Node 22.15 或更高。

## 使用

```
/context-trace          诊断当前会话，评审用 dsh 当前的模型
/context-trace local    只做本地检测，不调模型，几秒返回
```

它返回一段摘要和报告开头的两节，以及完整报告的路径（在系统临时目录下，`report.md` 是报告，`details.md` 是逐步的流水和完整证据）。命令的输出不会进入对话上下文，不影响之后的对话。

### 花多少

评审会用你在 dsh 里配置的模型发请求，算在你的额度里，而且要等：实测 3 步的会话约 16 次评审调用，5 步约 23 次、等了两分半钟（当时接口上还有别的任务在跑，空闲时会快一些）。命令执行期间没有进度提示。步数多的会话先用 `local` 看上下文构成，需要时再跑完整的。

评审调用会把思考强度设成低档，不沿用会话里配置的档位：评审只是打分，高档思考每次要多等十几秒。

### 换一个评审模型

想用别的模型做评审（比如更强的模型），配一个 Anthropic Messages 兼容的接口，插件会优先用它：把 `TRACER_BASE_URL` 和 `TRACER_API_KEY` 写进 `~/.context-tracer/` 下任意以 `.env` 结尾的文件，或者设在启动 dsh 的环境里。会话内容会发给这个接口。

`TRACER_PLUGIN_JUDGE` 可以强制指定：`dsh` 用 dsh 的模型，`http` 用上面配的接口，`off` 不评审。

其余环境变量和九类污染的定义与命令行相同，见 [core/README.md](../core/README.md)。

## 现在能做什么

| 功能 | 状态 |
|---|---|
| 上下文构成：按来源统计，含工具定义 | 可用，不调模型 |
| 重复内容 | 可用，不调模型 |
| 污染线索 | 可用，要评审 |
| 输出有没有违反指令的明文要求 | 可用，要评审 |
| 来源追踪（这段文字最早从哪来） | 可用 |
| 追一个词、查看原文（`trace`、`inspect`） | 插件里没有，用命令行对会话文件跑 |
| 消融（删掉重发，确认因果） | 不支持 |
| 子 agent 的会话 | 不诊断，只看当前会话 |
| 发生过上下文压缩的会话 | 能跑，但输入是按日志重建的，可能和真实请求有出入，报告里会提示 |

几点说明：

- **工具定义是大头。** dsh 每次请求都带着全部工具的定义。实测一个 7 步的会话，工具定义占输入的 56%，系统提醒占 29%，系统指令占 11%，真正的对话内容不到 4%。
- **线索不是结论。** 评审不了解你的任务，报出的线索要对照原文看。会话文件在 `~/.dsh/sessions/` 下，可以用命令行的 `inspect` 查。
- **dsh 自己的系统提醒不算素材。** 工作区说明、技能列表这类以 `<system-reminder>` 包着的消息按指令处理，不会被当成污染源。
- **用 dsh 的模型做评审，是在短样本上验证的。** 用 deepseek-flash 跑评测样本，六类里四类 16/16、两类 14/16，对照评审五类都是 8/8，和默认的评审模型同一水平。真实长会话上没有对比过。

## 验证情况

在本机的 dsh 上实际跑过，模型是真实的 DeepSeek 模型：

- **安装**（0.1.1 时验证）：在一份从 npm 新下载的 dsh 0.2.2-rc.5 上，按索引里的提交用 `dsh plugin add` 从 GitHub 安装，dsh 识别为组合包，命令出现在命令列表里。
- **用 dsh 的模型评审**（0.2.1）：agent 依次列目录、读一个不存在的文件、两次读 `package.json`，共 5 步，然后执行 `/context-trace`。评审走的是 dsh 当前的 deepseek-flash，共 23 次调用，用时 155 秒；那条读文件失败的工具结果被列为「工具失败被当成正常结果」的嫌疑，没有算线索，因为 agent 如实说了文件不存在。
- **较长的会话**（0.1.1）：7 步、6 次工具调用的会话，评审 22 次调用。同一个文件被读了两次，重复被检出。
- **不污染会话**：命令执行后查了会话日志，命令的输入和输出记在不进对话的事件里。

没有验证的：

- 0.2.0 从 GitHub 装进了新下载的 dsh 并确认命令已注册，但那一版评审沿用会话的高档思考，5 步的会话 4 分钟没跑完；0.2.1 改成低档后是在源码版的 dsh 上验证的，没有再装一遍。
- 通过「发现」标签页的界面安装（索引文件用 dsh 自己的解析器校验过，界面上的操作没有点过）。
- 几十步的长会话、带子 agent 的会话、发生过压缩的会话。
- 命令是同步执行的，评审时没有进度提示。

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
