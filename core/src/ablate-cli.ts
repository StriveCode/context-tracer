/**
 * 消融入口，由 cli.ts 分发。
 * 用法：node src/cli.ts ablate <trajectory.jsonl> --segment <段号> --rule <污染类型 id> [--k 10] [--control <段号>] [--out <目录>]
 */
import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { ablate, renderAblation } from './ablate.ts'
import { collectTrajectory } from './collect/trajectory.ts'
import { stats } from './llm.ts'
import { loadRules } from './rules.ts'

const USAGE = '用法：node src/cli.ts ablate <trajectory.jsonl> --segment <段号，如 s1.9> --rule <污染类型 id> [--k 10] [--control <段号>] [--out <目录>]'
function fail(message: string): never {
  console.error(`错误：${message}`)
  process.exit(1)
}

const args = process.argv.slice(3)
const VALUE_FLAGS = ['--segment', '--rule', '--k', '--control', '--out']
const flag = (name: string) => {
  const at = args.indexOf(name)
  if (at < 0) return undefined
  if (args[at + 1] === undefined || args[at + 1].startsWith('--')) fail(`${name} 后面要跟值。${USAGE}`)
  return args[at + 1]
}
const file = args.find((a, i) => !a.startsWith('--') && !VALUE_FLAGS.includes(args[i - 1]))
const segmentId = flag('--segment')
const ruleId = flag('--rule')
if (!file || !segmentId || !ruleId) fail(USAGE)
if (!existsSync(file) || !statSync(file).isFile()) fail(`找不到轨迹文件：${file}`)
if (!process.env.TRACER_BASE_URL || !process.env.TRACER_API_KEY) fail('消融要重发请求，必须配置 TRACER_BASE_URL 和 TRACER_API_KEY。')
const k = Number(flag('--k') ?? 10)
if (!Number.isInteger(k) || k < 2 || k > 30) fail('--k 要是 2 到 30 之间的整数。少于 10 次的结论不可靠。')

const { run } = collectTrajectory(file)
const rule = loadRules().find(r => r.id === ruleId) ?? fail(`没有这个污染类型：${ruleId}。可用的：${loadRules().map(r => r.id).join('、')}`)
const stage = run.stages.find(s => s.segments.some(g => g.id === segmentId)) ?? fail(`没有这个段号：${segmentId}。段号见诊断报告「嫌疑清单」的「段号」列。`)
const target = stage.segments.find(g => g.id === segmentId)!
const controlId = flag('--control')
const control = controlId ? stage.segments.find(g => g.id === controlId) ?? fail(`对照段 ${controlId} 不在环节 ${stage.id} 里。`) : undefined

console.error(`消融 ${stage.id} ${stage.name} 的段 ${segmentId}，每组重发 ${k} 次，约 ${k * 3} 次环节重发加 ${k * 3} 次评审。环节重发用轨迹里记录的原模型和原参数。`)
let result
try {
  result = await ablate(stage, target, rule, { k, control, cacheDir: process.env.TRACER_CACHE_DIR || undefined, onProgress: (d, t) => { if (d % 5 === 0 || d === t) console.error(`[重发 ${d}/${t}]`) } })
} catch (e) {
  fail(String(e instanceof Error ? e.message : e).slice(0, 300))
}
const outDir = resolve(flag('--out') ?? 'out/report')
mkdirSync(outDir, { recursive: true })
const out = join(outDir, `ablation-${segmentId}-${ruleId}.md`)
writeFileSync(out, renderAblation(stage, target, rule, result, { calls: stats.calls, cachedHits: stats.cachedHits }))
const pct = (v: number | undefined) => (v === undefined ? '—' : `${Math.round(v * 100)}%`)
const WORD = { confirmed: '确认', 'not-confirmed': '没有确认', unstable: '无法判断（原样重发不稳定出症状）', nonspecific: '没有确认（删无关段也下降）' }
console.log(`结论：${WORD[result.verdict]}。出症状占比：原样 ${pct(result.rates.B)}，删嫌疑段 ${pct(result.rates.D)}，删无关段 ${pct(result.rates.U)}。新发模型调用 ${stats.calls} 次${stats.cachedHits ? `，取自缓存 ${stats.cachedHits} 次` : ''}，输入约 ${stats.input} token。`)
console.log(`消融报告：${out}`)
