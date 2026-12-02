# skill：agent-context-trace

一个通用 skill。装上之后，agent 在用户说「这次运行结果不对，帮我查是哪一步带偏的」时，会按固定步骤跑诊断、读报告、向用户说明，必要时做消融确认。

skill 本身只有一份说明：[`agent-context-trace/SKILL.md`](agent-context-trace/SKILL.md)。实际干活的是 [`core/`](../core/README.md) 里的命令行，skill 通过 `<tool-root>` 指向它。

## 它让 agent 做什么

1. 检查前置条件：Node 版本、依赖、模型接口的环境变量。
2. 后台运行诊断命令，等它结束。
3. 读报告，向用户逐条说明：最早出症状的环节、每一处「已传染」的证据和来源、哪些像误报、有哪些没检查。
4. 用户要确认因果时，先报花费、得到同意，再跑消融。

## 它不让 agent 做什么

这些写在 SKILL.md 的「约束」里，和上面的步骤同样重要：

- 不直接读轨迹文件。轨迹很大，而且可能含不能外传的内容。
- 不自己找模型接口密钥，不读取或打印存密钥的文件。
- 报告只写本地，不上传。
- 不把「已传染」说成因果。只有消融给出「确认」才能说某段是原因，而且结论只能落到段，不能落到段里的某一句。

## 安装

skill 依赖仓库里的 `core/`，所以要保留整个仓库，不能只拷走 SKILL.md。

```bash
git clone https://github.com/StriveCode/context-tracer ~/tools/context-tracer
cd ~/tools/context-tracer/core && npm install
```

然后让 agent 能发现这个 skill。以 Claude Code 为例，把 skill 目录链接到 skills 目录：

```bash
ln -s ~/tools/context-tracer/skill/agent-context-trace ~/.claude/skills/agent-context-trace
```

用链接而不是拷贝。SKILL.md 按「往上两级再进 `core/`」找工具，这个相对位置要保持；如果你的 agent 不跟随链接解析路径，就在 SKILL.md 里把 `<tool-root>` 改成 `core/` 的绝对路径。

其他 agent 按各自加载 skill 的方式处理，SKILL.md 是标准的 frontmatter 加正文。

## 使用前要准备的

- 一份轨迹文件。支持的格式见 [core/README.md](../core/README.md#输入格式)。
- 模型接口的两个环境变量 `TRACER_BASE_URL` 和 `TRACER_API_KEY`。agent 不会替你找，你要告诉它怎么加载，例如「用 `source ~/.tracer-env` 加载」。
- 可选：`TRACER_CACHE_DIR`。同一份轨迹重跑时不重复花钱。

## 验证情况

让一个没有任何背景的 agent 只凭 SKILL.md 处理一份被人为注入了一句改写指令的轨迹：它正确指回了注入点，跑了消融并如实转述了「确认」，还自己判断出报告里另一处「已传染」是误报。它在过程中记下了 28 处卡点，主要的问题已经在说明和报告里改掉。

要注意：验证的是修改之前的版本，只做过这一次。之后说明、报告格式和内置污染定义都改过，没有再让新的 agent 走第二遍。

## 改这个 skill 的时候

SKILL.md 是写给 agent 读的，改完最好的验证办法是再找一个全新的 agent 走一遍，让它列出照着做时卡住和要猜的地方。报告格式和 SKILL.md 里的「报告里的词」一节要一起改，两边对不上是之前最常见的问题。
