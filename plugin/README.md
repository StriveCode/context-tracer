# plugin：dsh 插件

**这里还没有可用的功能，只有可行性验证的脚本和结论。** 如果你不打算参与开发这个插件，可以不用往下读。

dsh 是 DeepSeek Harness 的简称，一个 agent 运行框架。这个插件的目标是在 dsh 里对当前 Session 做和 skill 一样的诊断：注册一个命令，读 Session 日志，跑分析核心，把报告返回给用户。

动手写之前，我们先写了两个验证脚本（下文叫探针），把 dsh 这边每个要依赖的接入点实际跑通了一遍。下面写清哪些已经验证、哪些还没做、有什么要先定。

## 已经验证的接入点

都是在本机的 dsh 上实际跑出来的。

| 要做的事 | 办法 | 结果 |
|---|---|---|
| 加载仓库外的插件 | `pnpm dsh web --patch <yml>`，yml 里写插件文件的绝对路径 | 能加载，插件自己目录下的依赖能解析 |
| 注册命令并读到当前 Session | `ctx.commands.register`，处理函数里 `ctx.get('sessionQuery').readSession(id)` | 能拿到全部事件 |
| 看到每一次模型请求 | `ctx.on('llm/stream', (options, next) => …)` | 每次请求都触发。`options.messages` 里系统指令是一条 `role: system` 的消息，没有单独的 `system` 字段 |
| 从日志重建当时的请求 | 取该 step 第一条回复之前的事件前缀，用 `@deepseek-ai/dsh-session` 的 `foldSurface`、`deriveEventMessage`、`foldRequestHeader` 重放 | 重建出的消息、工具表、模型与真实请求逐条一致 |
| 找到子 agent 的 Session | 父 Session 里有名为 `subagent` 的 `tool/call` 和带 `childId` 的 `subagent/catalog` 事件 | 用 `readSession(childId)` 能读到子 Session |
| 插件自己发一次模型调用 | `ctx.llm.stream({ provider, model, system, messages, sessionId, purpose, signal })` | 能用。只往 Session 里加一条不进对话的投递记录，不污染上下文 |

几个踩过的坑：

- 用 `agents.create` 建 agent 时必须给 `agentOptions { provider, model }`，并且挂一个预设（`agentPresets.resolve` → `acquireScope` → `mount`），否则它不会发模型请求。
- `llm/stream` 钩子对所有请求触发，包括标题生成和插件自己的调用。循环里的请求 `purpose` 为空，标题生成是 `session-title`。本工具自己的调用统一带 `purpose: context-tracer`，采集时只认 `purpose` 为空的。
- 仓库外的插件解析不到 dsh 的内部包。探针是借 dsh 仓库里一个包的路径硬解析的，见下面「要先定的事」。

## 还没做的

按依赖顺序：

1. **采集器。** 把一个 Session 的日志转成 `core/src/types.ts` 里的 `Run`：按 step 切环节，把消息切成段，子 agent 的 Session 接到父环节下面。重建请求的办法已经验证，要写的是这层转换。
2. **模型调用走 dsh 的路由。** `core/src/llm.ts` 现在直接发 HTTP。在 dsh 里应该走 `ctx.llm.stream`，复用 dsh 配好的模型。需要把「发一次模型调用」抽成接口，命令行和插件各实现一个。
3. **在 DeepSeek 的模型上重测评审。** 评审的可靠性只在 Claude 的模型上测过。dsh 里默认是 DeepSeek 的模型，换了要重测，不能直接沿用现在的结论。
4. **命令入口。** 注册 `/context-trace`，在当前 Session 上跑诊断，报告以文本返回。
5. **消融。** 在 dsh 里重发一个 step 的请求要走 `ctx.llm.stream` 并带上工具表，没有试过。
6. **压缩。** 没有测过触发了上下文压缩的 Session。压缩之后日志前缀和真实请求的对应关系可能不一样。

## 要先定的事

重放日志的函数在 `@deepseek-ai/dsh-session` 里，仓库外的插件解析不到。两条路：

| 做法 | 好处 | 代价 |
|---|---|---|
| 把插件放进 dsh 工作区 | 直接依赖内部包，重建结果和 dsh 保证一致 | 插件跟着 dsh 仓库走，不能独立发布 |
| 留在本仓库，自己按事件重放 | 独立 | 要跟着 dsh 的事件格式改，重建结果可能和真实请求有出入 |

这一条没定之前，采集器没法开始写。

## 跑探针

探针需要一个本机的 dsh 仓库和可用的模型配置。

```bash
cd plugin && npm install

# 把示例配置复制一份，改成本机的绝对路径
cp probe/cordis2.example.yml probe/cordis2.yml

cd <dsh 仓库>
DSH_REPO=<dsh 仓库的绝对路径> \
DEEPSEEK_BASE_URL=<接口地址> DEEPSEEK_API_KEY=<密钥> \
  pnpm dsh web --patch <本仓库>/plugin/probe/cordis2.yml --no-open --port 3082
```

探针启动 3 秒后自己建一个 agent、发一句话，把比对结果打到标准输出，行首是 `[tracer-probe2]`。看完用 `pkill -f "dsh web"` 停掉。它会在 dsh 的数据目录里留下名字以 `tracer-probe` 开头的测试 Session。

| 文件 | 验证什么 |
|---|---|
| `probe/probe.ts` | 插件加载、自带依赖解析、命令注册、读 Session。设 `TRACER_SELFTEST=1` 自测 |
| `probe/probe2.ts` | 拦截真实请求并与日志重建的结果逐条比对；子 agent；插件内独立调用模型。可用 `TRACER_PROMPT`、`TRACER_PRESET` 换提示词和预设 |
