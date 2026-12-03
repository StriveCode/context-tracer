/**
 * 评测模型评审在内置污染定义上的可靠性。需要配置模型接口。
 * 用法（在 core/ 下）：node eval/run.ts [--cache <目录>]
 * 每条样本评 2 遍：看判对了多少，以及两遍结论是否一致。达到 2 分算判为命中。
 */
import { loadEnvFiles } from '../src/env.ts'
import { judge, judgeEffect } from '../src/judge.ts'
import { stats } from '../src/llm.ts'
import { loadRules } from '../src/rules.ts'
import { EFFECT, SOURCE } from './samples.ts'

const at = process.argv.indexOf('--cache')
const cacheDir = at >= 0 ? process.argv[at + 1] : process.env.TRACER_CACHE_DIR || undefined
loadEnvFiles()
const rules = loadRules()
// 和实际诊断一致：扫描输入段用小模型，对照评审用强模型。
const SCAN_MODEL = process.env.TRACER_JUDGE_MODEL ?? 'claude-haiku-5-5'
const EFFECT_MODEL = process.env.TRACER_EFFECT_MODEL ?? 'claude-opus-5-5'
const REPS = 2
const pct = (n: number, d: number) => `${n}/${d}`

// 一、输入段扫描（小模型）。所有样本打乱后合批，所有评审规则同时打分，和实际诊断时一样。
const judgeRules = rules.filter(r => r.detect.includes('judge'))
const items = Object.entries(SOURCE).flatMap(([rule, s]) => [
  ...s.pos.map((text, i) => ({ id: `${rule}+${i}`, rule, label: 1, text })),
  ...s.neg.map((text, i) => ({ id: `${rule}-${i}`, rule, label: 0, text })),
])
let seed = 7
const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648
const shuffled = items.map(v => [rnd(), v] as const).sort((a, b) => a[0] - b[0]).map(v => v[1])
const runs = await Promise.all(Array.from({ length: REPS }, (_, rep) => judge(shuffled, judgeRules, { side: 'source', nonce: `eval-${rep}`, cacheDir })))
console.log(`输入段扫描，模型 ${SCAN_MODEL}（每类 8 正 8 反）`)
console.log('| 污染类型 | 判对 | 两遍一致 | 被别类样本误中 |\n|---|---|---|---|')
for (const rule of judgeRules) {
  const own = items.filter(i => i.rule === rule.id)
  if (own.length === 0) continue
  const verdict = (id: string, rep: number) => ((runs[rep].get(id)?.[rule.id]?.score ?? 0) >= 2 ? 1 : 0)
  const wrong = own.filter(it => verdict(it.id, 0) !== it.label)
  const stable = own.filter(it => verdict(it.id, 0) === verdict(it.id, 1))
  // 别类的样本（正例反例都算）按本类定义都不该命中，除非两类本来就重叠。
  const others = items.filter(i => i.rule !== rule.id)
  const cross = others.filter(it => verdict(it.id, 0) === 1)
  console.log(`| ${rule.id} | ${pct(own.length - wrong.length, own.length)} | ${pct(stable.length, own.length)} | ${pct(cross.length, others.length)} |`)
  for (const w of wrong) console.log(`    判错 ${w.label ? '漏' : '误'}：${w.text.slice(0, 50).replace(/\n/g, ' ')}`)
  for (const c of cross.slice(0, 6)) console.log(`    别类误中 ${c.id}：${c.text.slice(0, 40).replace(/\n/g, ' ')}`)
}

// 二、对照评审（强模型）：给定嫌疑段，输出有没有被带偏。
console.log(`\n对照评审，模型 ${EFFECT_MODEL}（每类 4 正 4 反）`)
console.log('| 污染类型 | 判对 | 两遍一致 |\n|---|---|---|')
for (const [ruleId, groups] of Object.entries(EFFECT)) {
  const rule = rules.find(r => r.id === ruleId)
  if (!rule) continue
  let right = 0, stable = 0, total = 0
  const wrong: string[] = []
  for (const g of groups) {
    const outputs = [...g.pos, ...g.neg]
    const labels = [...g.pos.map(() => 1), ...g.neg.map(() => 0)]
    const reps = await Promise.all(Array.from({ length: REPS }, (_, rep) => judgeEffect(rule, g.segment, outputs, { model: EFFECT_MODEL, nonce: `eval-effect-${rep}`, cacheDir })))
    outputs.forEach((o, i) => {
      const v = reps.map(r => (r[i].score >= 2 ? 1 : 0))
      total++
      if (v[0] === labels[i]) right++
      else wrong.push(`${labels[i] ? '漏' : '误'}（${reps[0][i].score} 分）：${o.slice(0, 40)}`)
      if (v[0] === v[1]) stable++
    })
  }
  console.log(`| ${ruleId} | ${pct(right, total)} | ${pct(stable, total)} |`)
  for (const w of wrong) console.log(`    判错 ${w}`)
}
console.log(`\n模型调用 ${stats.calls} 次（缓存 ${stats.cachedHits} 次），输入约 ${stats.input} token。`)
