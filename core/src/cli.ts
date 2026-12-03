/**
 * 命令行入口：诊断一份 trajectory.jsonl，写出报告。
 * 用法：node src/cli.ts <trajectory.jsonl> [--out <目录>] [--no-judge]
 * 配了 TRACER_BASE_URL 和 TRACER_API_KEY 才会调模型；没配或加 --no-judge 时只跑本地检测。
 * 消融（确认某段是不是病因）：node src/cli.ts ablate <trajectory.jsonl> --segment <段号> --rule <类型 id>，见 ablate-cli.ts。
 * 进度写到标准错误，最后的摘要写到标准输出。
 */
import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { loadEnvFiles } from './env.ts'
import { loadRun } from './load.ts'
import { countGroups as groupCount, diagnose } from './diagnose.ts'
import { judgeStats } from './judge.ts'
import { send, stats } from './llm.ts'
import { renderDetails, renderReport } from './report.ts'
import { loadRules } from './rules.ts'

// 密钥可以放在本机的配置文件里，这里先加载（见 env.ts）。
loadEnvFiles()

if (process.argv[2] === 'trace' || process.argv[2] === 'inspect') {
  await import('./tools-cli.ts')
  process.exit(process.exitCode ?? 0)
}

if (process.argv[2] === 'ablate') {
  await import('./ablate-cli.ts')
  process.exit(process.exitCode ?? 0)
}

const USAGE = '用法：node src/cli.ts <记录文件> [--out <目录>] [--no-judge] [--no-compliance] [--only <名称正则>]\n其他子命令：trace（追一个词）、inspect（查看原文）、ablate（消融）'

function fail(message: string): never {
  console.error(`错误：${message}`)
  process.exit(1)
}

const args = process.argv.slice(2)
const outAt = args.indexOf('--out')
if (outAt >= 0 && (args[outAt + 1] === undefined || args[outAt + 1].startsWith('--'))) fail(`--out 后面要跟目录。${USAGE}`)
const file = args.find((a, i) => !a.startsWith('--') && (outAt < 0 || i !== outAt + 1) && args[i - 1] !== '--only')
if (!file) fail(USAGE)
if (!existsSync(file) || !statSync(file).isFile()) fail(`找不到轨迹文件：${file}`)
const outDir = resolve(outAt >= 0 ? args[outAt + 1] : 'out/report')
const configured = Boolean(process.env.TRACER_BASE_URL && process.env.TRACER_API_KEY)
const useJudge = !args.includes('--no-judge') && configured

// 输入可以是 JSONL 运行日志、DeepSeek Harness 的会话日志，或 Langfuse 导出的调用记录。
const onlyAt = args.indexOf('--only')
const only = onlyAt >= 0 && args[onlyAt + 1] ? new RegExp(args[onlyAt + 1]) : undefined
const loaded = loadRun(file, only)
const { run, unpaired, badLines, unsupportedOps } = loaded
const fromDsh = loaded.kind === 'dsh'
const fromLangfuse = loaded.kind === 'langfuse'
if (loaded.skipped) console.error(`注意：按 --only 跳过了 ${loaded.skipped} 次调用。`)
if (unsupportedOps) console.error(`注意：会话里有 ${unsupportedOps} 处对话改写（如上下文压缩），重建出的输入可能和当时真实发出的请求有出入。`)
if (run.stages.length === 0) fail(`${file} 里没有找到模型调用（JSONL 运行日志的 request-payload 事件，或 dsh 会话的 assistant/message 事件）。${badLines ? `有 ${badLines} 行不是合法 JSON。` : ''}请确认文件格式，见 core/README.md「输入格式」。`)
if (badLines) console.error(`注意：跳过了 ${badLines} 行不合法的 JSON。`)
if (unpaired) console.error(`注意：${unpaired} 个请求没有配到回复，这些环节的输出为空，无法检查。`)

let rules
try {
  rules = loadRules()
} catch (e) {
  fail(`污染定义读取失败：${e instanceof Error ? e.message : e}`)
}

if (useJudge) {
  // 先发一次极小的调用验证接口可用，免得跑到一半才发现密钥不对。
  try {
    await send({ model: process.env.TRACER_JUDGE_MODEL ?? 'claude-haiku-5-5', max_tokens: 8, messages: [{ role: 'user', content: 'ok' }] })
  } catch (e) {
    fail(`模型接口不可用，没有开始诊断：${String(e instanceof Error ? e.message : e).slice(0, 300)}。检查 TRACER_BASE_URL、TRACER_API_KEY，或加 --no-judge 只跑本地检测。`)
  }
} else if (!args.includes('--no-judge')) {
  console.error('注意：没有配置 TRACER_BASE_URL / TRACER_API_KEY，只跑本地检测。')
}

const { results, failed } = await diagnose(run, rules, {
  useJudge,
  cacheDir: process.env.TRACER_CACHE_DIR || undefined,
  compliance: !args.includes('--no-compliance'),
  onStage: (done, total, stage) => console.error(`[${done}/${total}] ${stage.id} ${stage.name}`),
})
mkdirSync(outDir, { recursive: true })
const report = renderReport(run, results, { judged: useJudge, calls: stats.calls, cachedHits: stats.cachedHits, inputTokens: stats.input, outputTokens: stats.output, unpaired, badLines, failed, judgeMissed: judgeStats.missed, unsupportedOps, noRequest: fromDsh || fromLangfuse, preflight: useJudge })
writeFileSync(join(outDir, 'report.md'), report)
writeFileSync(join(outDir, 'details.md'), renderDetails(run, results))
const countGroups = (status: string) => groupCount(results, status)
const infected = countGroups('infected')
const unconfirmed = countGroups('unconfirmed')
const violatedCalls = useJudge && !args.includes('--no-compliance') ? results.filter(r => r.violations?.length).length : undefined
const suspect = results.reduce((n, r) => n + r.suspects.filter(s => s.status === 'suspect').length, 0)
console.log(`环节 ${run.stages.length} 个；线索 ${infected} 条，待核实 ${unconfirmed} 处，嫌疑 ${suspect} 处${violatedCalls === undefined ? '' : `，${violatedCalls} 次调用没遵守指令的明文要求`}；${useJudge ? `新发模型调用 ${stats.calls} 次${stats.cachedHits ? `，取自缓存 ${stats.cachedHits} 次` : ''}` : '未调用模型，只做了本地检测'}${failed.length ? `；${failed.length} 个环节检测失败` : ''}`)
console.log(`报告（已覆盖同名旧文件）：${join(outDir, 'report.md')}；逐次调用的明细在同目录 details.md`)
if (failed.length) process.exitCode = 3
