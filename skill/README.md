# skill：agent-context-trace

一个通用 skill。装上之后，agent 在用户说「这次运行结果不对，帮我查是哪一步带偏的」时，会按固定步骤跑诊断、读报告、向用户说明，必要时做消融确认。

skill 本身只有一份说明：[`agent-context-trace/SKILL.md`](agent-context-trace/SKILL.md)。实际干活的是 [`core/`](../core/README.md) 里的命令行，skill 通过 `<tool-root>` 指向它。

## 它让 agent 做什么

1. 先不调模型跑一遍全量：上下文花在哪、哪里重复、有哪些环节。很多问题到这一步就有答案。
2. 用户提到具体的词或写法时，用 `trace` 追它从哪来。
3. 需要查污染或合规时，挑环节做模型评审，先报花费。
4. 逐条对照原文核实工具给的线索，排除按设计就该这样的。
5. 结论先行地汇报：最主要的问题、三到五条核实过的结论、排除了什么、没做什么。
6. 用户要确认因果时，先报花费、得到同意，再跑消融。

## 它不让 agent 做什么

这些写在 SKILL.md 的「约束」里，和上面的步骤同样重要：

- 不直接读记录文件。它很大，而且可能含不能外传的内容。要看原文只能用 `inspect` 和 `trace`，它们只取点名的那一小块。
- 不自己找模型接口密钥，不读取或打印存密钥的文件。
- 报告只写本地，不上传。
- 不把没核实过的线索当成发现报给用户。实测工具报的线索大部分不成立，所以核实是必需的一步，不是可选项。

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

现在这份说明是按几次实际使用重写的：两类真实项目的运行记录，其中一类来自 Langfuse。重写的依据是这几次里卡住的地方：一开始没有先跑不用模型的部分、追一个词要临时写脚本、核实线索没有正式的办法、汇报时先讲过程后讲结论。

早先的版本让一个没有任何背景的 agent 实走过一次，它正确指回了人为注入的问题并跑了消融。**重写之后的版本还没有让新的 agent 实走过。**

## 改这个 skill 的时候

SKILL.md 是写给 agent 读的，改完最好的验证办法是再找一个全新的 agent 走一遍，让它列出照着做时卡住和要猜的地方。报告格式和 SKILL.md 里的「报告里的词」一节要一起改，两边对不上是之前最常见的问题。
