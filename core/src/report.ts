/** 把一次诊断写成 Markdown 报告。结论在前，细节在后。 */

import type { Violation } from './compliance.ts'
import type { RuleScore, Suspect } from './detect.ts'
import { originOf } from './origin.ts'
import { containment, estimateTokens, grams } from './text.ts'
import type { Run, Stage } from './types.ts'

export interface StageResult {
  stage: Stage
  output: Record<string, RuleScore>
  suspects: Suspect[]
  /** 输出违反本环节明文要求的地方。undefined 表示没有检查。 */
  violations?: Violation[]
}

const STATUS = { infected: '线索', unconfirmed: '待核实', suspect: '嫌疑' }
const cell = (t: string) => t.replace(/\|/g, '｜').replace(/\s+/g, ' ')

interface Dup { tokens: number; a: string; b: string; sample: string }
interface Redundancy { tokens: number; dups: Dup[]; repeated?: { sample: string; times: number; tokens: number } }

/** 重复的行至少这么长才算，免得把「好的。」这类短句算进去。 */
const MIN_DUP_LINE = 30

/**
 * 同一次请求里重复的内容。两种算法取大的：
 *  - 按段：两段 100 token 以上的输入几乎相同（重合 90% 以上）；
 *  - 按行：同一行文字（30 字以上）出现了不止一次。按段统计依赖分段正好对齐，长文本被切成片后会漏，按行不受影响。
 */
function redundancy(stage: Stage): Redundancy {
  const dups: Dup[] = []
  const big = stage.segments.filter(s => estimateTokens(s.text) >= 100).map(s => ({ s, g: grams(s.text) }))
  for (let i = 0; i < big.length; i++) {
    for (let j = 0; j < i; j++) {
      if (containment(big[i].g, big[j].g) >= 0.9 && containment(big[j].g, big[i].g) >= 0.9) {
        dups.push({ tokens: estimateTokens(big[i].s.text), a: big[i].s.label, b: big[j].s.label, sample: big[i].s.text.replace(/\\n/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 70) })
        break
      }
    }
  }
  const bySegment = dups.reduce((n, d) => n + d.tokens, 0)
  const seen = new Map<string, { line: string; times: number }>()
  let byLine = 0
  for (const g of stage.segments) {
    for (const line of g.text.split(/\\n|\n/)) {
      const k = line.replace(/\s+/g, '')
      if (k.length < MIN_DUP_LINE) continue
      const hit = seen.get(k)
      if (hit) {
        hit.times++
        byLine += estimateTokens(line)
      } else seen.set(k, { line, times: 1 })
    }
  }
  let repeated: Redundancy['repeated']
  for (const v of seen.values()) {
    if (v.times < 2) continue
    const tokens = estimateTokens(v.line) * (v.times - 1)
    if (!repeated || tokens > repeated.tokens) repeated = { sample: v.line.replace(/\s+/g, ' ').trim().slice(0, 70), times: v.times, tokens }
  }
  return { tokens: Math.max(bySegment, byLine), dups, repeated }
}

/** 把来源写成一句话。 */
function originText(run: Run, stage: Stage, s: Suspect): string {
  const seg = stage.segments.find(g => g.id === s.segmentId)
  if (!seg) return ''
  if (seg.source === 'system' || seg.source === 'instruction') return '本环节的指令，不是上游产出'
  const o = originOf(run, run.stages.indexOf(stage), seg, s.sourceScore.evidence[0])
  const name = (id: string) => `${id} ${run.stages.find(x => x.id === id)?.name ?? ''}`.trim()
  const what = o.by === 'quote' ? '证据原句' : '这段内容'
  if (o.kind === 'produced') return `${what}最早由 ${name(o.stageId)} 写出`
  if (o.relay) return `${what}是外部材料，最早作为输入出现在 ${name(o.stageId)}，经 ${name(o.relay)} 的输出原样转述到这里`
  return o.stageId === stage.id ? `${what}没有在任何更早的环节出现过，是本环节首次带入的外部材料` : `${what}不是任何环节写出的，最早作为输入出现在 ${name(o.stageId)}`
}

export interface ReportInfo { judged: boolean; calls: number; cachedHits?: number; inputTokens: number; outputTokens: number; unpaired?: number; badLines?: number; judgeMissed?: number; unsupportedOps?: number; noRequest?: boolean; preflight?: boolean; failed?: { stage: string; error: string }[] }

/** 环节类型：同一种调用（同一个步骤名）归在一起。 */
const typeOf = (stage: Stage) => String(stage.meta.purpose ?? stage.name)
const tokensOf = (stage: Stage) => stage.segments.reduce((n, s) => n + estimateTokens(s.text), 0)
const pct = (part: number, whole: number) => (whole > 0 ? `${(part / whole * 100).toFixed(part / whole < 0.1 ? 1 : 0)}%` : '0%')
const num = (n: number) => n.toLocaleString('en-US')
/** 证据在正文里最多显示这么长，完整内容在明细文件里。 */
const EVIDENCE_MAX = 220
const quote = (t: string | undefined) => {
  const s = (t ?? '').replace(/\s+/g, ' ').trim()
  if (!s) return '（无）'
  return s.length > EVIDENCE_MAX ? `${s.slice(0, EVIDENCE_MAX)}……` : s
}
/** 正文里最多展开这么多处问题，其余只计数。 */
const MAX_FINDINGS = 10

/**
 * 主报告：先给结论，再按环节类型汇总，逐次调用的流水放在明细里（见 renderDetails）。
 * @param detailsFile 明细文件的名字，报告里用它指路。
 */
export function renderReport(run: Run, results: StageResult[], info: ReportInfo, detailsFile = 'details.md'): string {
  const lines: string[] = []
  // 同一环节同一类污染常有多段命中（长段细切后尤其如此），合成一处，以分数最高的那段为代表。
  const groupsOf = (status: Suspect['status']) => results.flatMap(r => {
    const byRule = new Map<string, Suspect[]>()
    for (const s of r.suspects) if (s.status === status) byRule.set(s.ruleId, [...(byRule.get(s.ruleId) ?? []), s])
    return [...byRule.values()].map(list => ({ r, s: list[0], more: list.length - 1 }))
  })
  const infected = groupsOf('infected')
  const unconfirmed = groupsOf('unconfirmed')
  const suspects = results.flatMap(r => r.suspects.filter(s => s.status === 'suspect').map(s => ({ r, s })))

  // 按环节类型汇总。
  interface TypeRow { type: string; calls: number; tokens: number; dupTokens: number; dupCalls: number; infected: number; unconfirmed: number; suspect: number; violated: number; worst?: { r: StageResult; red: Redundancy; tokens: number } }
  const types = new Map<string, TypeRow>()
  let argOnly = 0
  for (const r of results) {
    const key = typeOf(r.stage)
    const row = types.get(key) ?? { type: key, calls: 0, tokens: 0, dupTokens: 0, dupCalls: 0, infected: 0, unconfirmed: 0, suspect: 0, violated: 0 }
    const tokens = tokensOf(r.stage)
    const red = redundancy(r.stage)
    const dupTokens = red.tokens
    row.calls++
    row.tokens += tokens
    row.dupTokens += dupTokens
    if (dupTokens > 0) row.dupCalls++
    if (dupTokens > (row.worst?.red.tokens ?? 0)) row.worst = { r, red, tokens }
    // 和正文同一个口径：同一环节的同一类算一处。
    for (const status of ['infected', 'unconfirmed', 'suspect'] as const) row[status] += new Set(r.suspects.filter(s => s.status === status).map(s => s.ruleId)).size
    if (r.violations?.length) row.violated++
    if (r.stage.meta.argOnly) argOnly++
    types.set(key, row)
  }
  const rows = [...types.values()].sort((a, b) => b.tokens - a.tokens)
  const total = rows.reduce((n, r) => n + r.tokens, 0)
  const totalDup = rows.reduce((n, r) => n + r.dupTokens, 0)
  const dupRows = rows.filter(r => r.dupTokens > 0).sort((a, b) => b.dupTokens - a.dupTokens)

  lines.push('# 上下文诊断报告', '', `运行：\`${run.id}\`。共 ${num(run.stages.length)} 次模型调用（下文叫「环节」），${rows.length} 种环节，输入合计约 ${num(total)} token。`, '')

  lines.push('## 先看这里', '')
  if (infected.length > 0) lines.push(`- **污染**：${infected.length} 条「线索」，最早的在 ${infected[0].r.stage.id} ${infected[0].r.stage.name}（${infected[0].s.ruleName}）。见「发现的问题」。线索是值得核对的地方，不是结论。`)
  else if (info.judged) lines.push('- **污染**：没有发现输入和输出都命中的污染。')
  else lines.push('- **污染**：这次没有调模型，只查了靠关键词能认的几类（占位符、客套话残留、示例照抄），没有发现。夹带指令、工具失败被忽略、推测被当成事实这几类**没有检查**。')
  const violated = results.filter(r => r.violations?.length)
  const checked = results.filter(r => r.violations !== undefined).length
  if (violated.length > 0) lines.push(`- **没遵守指令**：${violated.length} 次调用的输出违反了本环节指令里的明文要求（共检查 ${checked} 次）。见「没遵守的明文要求」。`)
  else if (checked > 0) lines.push(`- **没遵守指令**：检查了 ${checked} 次调用，没有发现输出违反指令明文要求的。`)
  if (unconfirmed.length > 0 || suspects.length > 0) lines.push(`- **待核实 ${unconfirmed.length} 处，嫌疑 ${suspects.length} 条**：没有算进结论，见「发现的问题」末尾。`)
  if (totalDup > 0) lines.push(`- **冗余**：同一次请求里重复出现的大段合计约 ${num(totalDup)} token，占全部输入的 ${pct(totalDup, total)}。最集中的是「${dupRows[0].type}」，占它自己输入的 ${pct(dupRows[0].tokens ? dupRows[0].dupTokens : 0, dupRows[0].tokens)}。见「冗余」。`)
  else lines.push('- **冗余**：没有发现同一次请求里重复的大段。')
  if (rows.length > 1) lines.push(`- **开销**：「${rows[0].type}」占全部输入的 ${pct(rows[0].tokens, total)}（${num(rows[0].calls)} 次调用，平均每次约 ${num(Math.round(rows[0].tokens / rows[0].calls))} token）。见「上下文花在哪」。`)
  lines.push(`- 每个环节的流水和完整证据在同目录的 \`${detailsFile}\`。`, '')

  lines.push('## 发现的问题', '')
  if (infected.length === 0 && unconfirmed.length === 0 && suspects.length === 0) lines.push(info.judged ? '没有发现污染线索。' : '没有（只做了本地检测）。', '')
  if (infected.length > 0) {
    lines.push(`共 ${infected.length} 条「线索」（输入像污染源，而且两次对照评审都认为输出出现了对应症状；同一环节的同一类算一条），按发生先后${infected.length > MAX_FINDINGS ? `列出前 ${MAX_FINDINGS} 处` : '列出'}。`, '')
    infected.slice(0, MAX_FINDINGS).forEach(({ r, s, more }, i) => {
      lines.push(
        `### ${i + 1}. ${r.stage.id} ${r.stage.name}：${s.ruleName}`, '',
        `- 源头段：\`${s.segmentId}\`，位置 ${s.label}${more > 0 ? `；同环节另有 ${more} 段同类命中` : ''}`,
        `- 来源：${originText(run, r.stage, s)}`,
        `- 分数：输入 ${s.sourceScore.score}，输出 ${s.outputScore?.score ?? '—'}（0–3，2 算命中）；类型 id \`${s.ruleId}\``, '',
        '输入里：', '', `> ${quote(s.sourceScore.evidence[0])}`, '',
        '输出里：', '', `> ${quote(s.outputScore?.evidence[0])}`, '')
    })
    lines.push('线索不是结论：评审不了解业务，会把按设计应有的内容当成问题。用 inspect 子命令对照原文逐条核实；要确认因果，对它做消融。', '')
  }
  if (unconfirmed.length > 0) {
    lines.push(`**待核实 ${unconfirmed.length} 处**（两头都命中，但评审缺少判断依据，不算进结论）：`, '')
    for (const { r, s } of unconfirmed.slice(0, MAX_FINDINGS)) lines.push(`- ${r.stage.id} ${r.stage.name}：${s.ruleName}，段 \`${s.segmentId}\`。输入里：${quote(s.sourceScore.evidence[0]).slice(0, 80)}`)
    if (unconfirmed.length > MAX_FINDINGS) lines.push(`- ……另有 ${unconfirmed.length - MAX_FINDINGS} 处，见 \`${detailsFile}\`。`)
    lines.push('')
  }
  if (suspects.length > 0) {
    // 同一句证据在多个环节重复命中时合成一条。
    const merged = new Map<string, { rule: string; evidence: string; stages: string[] }>()
    for (const { r, s } of suspects) {
      const key = `${s.ruleId}\u0000${s.sourceScore.evidence[0] ?? s.label}`
      const m = merged.get(key) ?? { rule: s.ruleName, evidence: s.sourceScore.evidence[0] ?? s.label, stages: [] }
      if (!m.stages.includes(r.stage.id)) m.stages.push(r.stage.id)
      merged.set(key, m)
    }
    const list = [...merged.values()].sort((a, b) => b.stages.length - a.stages.length)
    lines.push(`**嫌疑 ${suspects.length} 条**（只有输入像污染源，输出没有对应症状），合并相同证据后 ${list.length} 种：`, '')
    for (const m of list.slice(0, MAX_FINDINGS)) lines.push(`- ${m.rule}：${quote(m.evidence).slice(0, 80)}。出现在 ${m.stages.length} 个环节（${m.stages.slice(0, 6).join('、')}${m.stages.length > 6 ? ' 等' : ''}）`)
    if (list.length > MAX_FINDINGS) lines.push(`- ……另有 ${list.length - MAX_FINDINGS} 种，见 \`${detailsFile}\`。`)
    lines.push('')
  }

  if (checked > 0) {
    lines.push('## 没遵守的明文要求', '')
    if (violated.length === 0) lines.push(`检查了 ${checked} 次调用，没有发现。`, '')
    else {
      lines.push(`检查了 ${checked} 次调用，${violated.length} 次的输出违反了本环节指令里明文写出的要求。按环节类型和被违反的要求归并：`, '')
      // 同一类环节里，同一条要求被违反多少次。要求的原文摘录每次略有出入，取前 16 个字归并。
      const groups = new Map<string, { type: string; rule: string; stages: string[]; evidence: string }>()
      for (const r of violated) {
        for (const v of r.violations!) {
          const key = `${typeOf(r.stage)}\u0000${v.rule.replace(/[\s「」『』“”"'，,。：:；;]/g, '').slice(0, 16)}`
          const g = groups.get(key) ?? { type: typeOf(r.stage), rule: v.rule, stages: [], evidence: v.evidence }
          if (!g.stages.includes(r.stage.id)) g.stages.push(r.stage.id)
          groups.set(key, g)
        }
      }
      const list = [...groups.values()].sort((a, b) => b.stages.length - a.stages.length)
      for (const g of list.slice(0, MAX_FINDINGS)) {
        const calls = types.get(g.type)?.calls ?? 0
        lines.push(`- **${g.type}**：「${quote(g.rule).slice(0, 70)}」在 ${calls} 次调用里有 ${g.stages.length} 次被违反（${g.stages.slice(0, 5).join('、')}${g.stages.length > 5 ? ' 等' : ''}）。`, `  - 例：${quote(g.evidence).slice(0, 90)}`)
      }
      if (list.length > MAX_FINDINGS) lines.push(`- ……另有 ${list.length - MAX_FINDINGS} 种，见 \`${detailsFile}\`。`)
      lines.push('', '每一条的要求和证据都核对过能在指令和输出的原文里找到。它分不清内容是这一步新写的还是上一步带过来的，逐条看一下。', '')
    }
  }

  lines.push('## 上下文花在哪', '', '| 环节类型 | 调用次数 | 输入 token | 占全部 | 平均每次 | 其中重复 | 线索 / 待核实 / 嫌疑 |', '|---|---|---|---|---|---|---|')
  // 占比不到 1%、又没有任何发现的环节类型合并成一行，免得表太长。
  const minor = rows.length > 12 ? rows.filter(r => r.tokens / total < 0.01 && r.dupTokens === 0 && r.infected + r.unconfirmed + r.suspect === 0) : []
  for (const r of rows.filter(x => !minor.includes(x))) lines.push(`| ${cell(r.type)} | ${num(r.calls)} | ${num(r.tokens)} | ${pct(r.tokens, total)} | ${num(Math.round(r.tokens / r.calls))} | ${r.dupTokens ? `${num(r.dupTokens)}（${pct(r.dupTokens, r.tokens)}）` : '—'} | ${r.infected} / ${r.unconfirmed} / ${r.suspect} |`)
  if (minor.length > 0) {
    const t = minor.reduce((n, r) => n + r.tokens, 0)
    const c = minor.reduce((n, r) => n + r.calls, 0)
    lines.push(`| 其余 ${minor.length} 种（各不到 1%） | ${num(c)} | ${num(t)} | ${pct(t, total)} | ${num(Math.round(t / c))} | — | 0 / 0 / 0 |`)
  }
  lines.push('', 'token 是按字数估的，用来比大小，不是计费数字。', '')

  // 按来源看：固定带着的指令和工具定义占多少，每次新给的材料占多少，累积的历史占多少。
  const KIND: Record<string, string> = { system: '系统指令', tools: '工具定义', instruction: '其他指令（如系统提醒）', user: '本次任务材料', tool: '工具结果', history: '对话历史', retrieval: '检索素材', example: '示例', upstream: '上游输出', summary: '压缩摘要', other: '其他' }
  const bySource = new Map<string, number>()
  for (const r of results) {
    for (const g of r.stage.segments) {
      const k = g.source === 'instruction' && g.label.startsWith('工具定义') ? 'tools' : g.source
      bySource.set(k, (bySource.get(k) ?? 0) + estimateTokens(g.text))
    }
  }
  lines.push('### 按来源', '', '| 来源 | 输入 token | 占全部 |', '|---|---|---|')
  for (const [k, v] of [...bySource.entries()].sort((a, b) => b[1] - a[1])) lines.push(`| ${KIND[k] ?? k} | ${num(v)} | ${pct(v, total)} |`)
  lines.push('')
  // 同一类环节的输入如果一次比一次大，说明上下文在累积。
  const growth: string[] = []
  for (const row of rows) {
    const seq = results.filter(r => typeOf(r.stage) === row.type).map(r => tokensOf(r.stage))
    if (seq.length < 3) continue
    const first = seq[0], last = seq[seq.length - 1], peak = Math.max(...seq)
    if (last >= first * 1.2 && last - first >= 500) growth.push(`- 「${row.type}」：第 1 次约 ${num(first)} token，最后一次（第 ${seq.length} 次）约 ${num(last)} token，是开始时的 ${(last / first).toFixed(1)} 倍${peak > last ? `，最大的一次约 ${num(peak)}` : ''}。`)
  }
  if (growth.length > 0) lines.push('输入在逐次变大的环节：', '', ...growth.slice(0, 5), '')

  lines.push('## 冗余', '')
  if (dupRows.length === 0) lines.push('没有发现同一次请求里重复的大段。', '')
  else {
    lines.push('这里的重复指：同一次请求里，同一段内容出现了不止一次。按整段比和按行比各算一遍，取大的。', '')
    const shown = dupRows.filter((r, i) => i < 3 || r.dupTokens / totalDup >= 0.02).slice(0, 6)
    for (const r of shown) {
      lines.push(`**${r.type}**：${num(r.calls)} 次调用里 ${num(r.dupCalls)} 次有重复，合计约 ${num(r.dupTokens)} token，占这类环节输入的 ${pct(r.dupTokens, r.tokens)}。`)
      if (r.worst) {
        const w = r.worst
        lines.push('', `- 最严重的一次：${w.r.stage.id} ${w.r.stage.name}，重复约 ${num(w.red.tokens)} token，占这次输入的 ${pct(w.red.tokens, w.tokens)}。`)
        if (w.red.repeated) lines.push(`- 重复最多的一行出现了 ${w.red.repeated.times} 次：“${w.red.repeated.sample}……”`)
        if (w.red.dups[0]) lines.push(`- 整段重复的例子：「${w.red.dups[0].a}」与「${w.red.dups[0].b}」内容相同，约 ${num(w.red.dups[0].tokens)} token。`)
        lines.push('')
      }
    }
    if (dupRows.length > shown.length) lines.push(`其余 ${dupRows.length - shown.length} 种环节的重复很少（合计约 ${num(dupRows.filter(r => !shown.includes(r)).reduce((n, r) => n + r.dupTokens, 0))} token），见 \`${detailsFile}\`。`, '')
  }
  lines.push('重复是否「稀释了核心指令」本报告不下结论：它取决于哪些是核心要求。', '')

  lines.push('## 没有检查的', '')
  if (!info.judged) lines.push('- 没有配置模型接口，评审类检测全部跳过：夹带指令、推测被当成事实、工具失败被忽略等没有检查；输出是否违反指令的明文要求也没有检查；AI 味只按词句匹配。')
  if (info.unpaired) lines.push(`- ${info.unpaired} 个请求在轨迹里没有配到回复，这些环节无法判断是否传染。`)
  if (info.badLines) lines.push(`- 轨迹里有 ${info.badLines} 行不是合法 JSON，已跳过；文件可能被截断。`)
  if (info.judgeMissed) lines.push(`- ${info.judgeMissed} 个输入段评审没有返回分数（补评一次后仍然没有），这些段没有检查。`)
  if (info.unsupportedOps) lines.push(`- 会话里有 ${info.unsupportedOps} 处对话改写（如上下文压缩），这里只按追加重放日志，重建出的输入可能和当时真实发出的请求有出入。`)
  for (const f of info.failed ?? []) lines.push(`- ${f.stage} 检测失败，没有结果：${f.error}`)
  if (info.noRequest) lines.push('- 输入是按记录重建的，没有当时发出的原始请求体，所以不支持消融；所有「线索」都只是相关性。')
  else lines.push('- 没有做消融重跑，所有「线索」都只是相关性。要确认某一处，用 cli.ts 的 ablate 子命令（`ablate <轨迹> --segment <段号> --rule <类型 id> --out <目录>`），它把该环节重发 30 次、再评审 30 次，共约 60 次模型调用；结果另写一份消融报告，不会更新本报告。', argOnly ? `- ${argOnly} 个环节（名称带「仅入参」）没有记录请求体：能看它的入参和输出，看不到实际的提示词，也不能做消融。` : '- 轨迹里没有发现缺请求体的模型步骤。')
  lines.push('')

  lines.push('## 怎么读', '',
    '- **环节**：一次模型调用，编号按发生先后。同一个步骤的多次调用归为一种「环节类型」。名称带「仅入参」的环节，轨迹里没有记录实际发给模型的请求，只有该步骤的入参和输出。',
    '- **段**：送进这次调用的一段输入。段号（如 `s1.4`）用于消融；「位置」是它在请求里的路径。',
    '- **分数**：0 到 3。0 没有，1 有迹象但不确定，2 明确存在，3 严重。达到 2 算命中。',
    '- **线索**：评审认为输入段像污染源，而且两次对照评审都认为输出出现了对应症状。它是值得去核对的地方，不是结论：评审不了解业务，会把按设计应有的内容当成问题。',
    '- **没遵守的明文要求**：输出违反了本环节指令里明文写出的要求。它不涉及哪段输入带偏了输出，只对比指令和输出；要求和证据都核对过能在原文里找到。',
    '- **待核实**：两头都命中，但评审缺少判断依据。两种情况：这类污染在定义里标了只报待核实（如示例照抄，只能看出原文重合，看不出该不该重合）；或者环节是「仅入参」的，看不到它的提示词。',
    '- **嫌疑**：只有输入段命中，输出没有对应症状。',
    '- **来源**：这段文字最早从哪来，由哪个上游环节写出，还是外部给的材料。靠原文逐字比对，改写过的内容追不到。它不证明较晚环节的症状是较早环节传下来的。', '')
  if (info.judged) lines.push(`本次诊断新发模型调用 ${info.calls} 次${info.preflight ? '（含 1 次接口可用性检查）' : ''}，输入约 ${num(info.inputTokens)} token，输出约 ${num(info.outputTokens)} token。${info.cachedHits ? `另有 ${info.cachedHits} 次直接取自本地缓存（TRACER_CACHE_DIR），没有重新调用。` : ''}`, '')
  return lines.join('\n')
}

/** 明细：逐次调用的流水、全部嫌疑的完整证据、每次调用的重复。给需要下钻的人看，主报告不依赖它。 */
export function renderDetails(run: Run, results: StageResult[]): string {
  const lines: string[] = ['# 诊断明细', '', `运行：\`${run.id}\`。这是 report.md 的附表，结论请看 report.md。`, '']
  lines.push('## 逐次调用', '', '| 环节 | 名称 | 输入约 token | 段数 | 线索 | 待核实 | 嫌疑 | 只看输出的文风分 |', '|---|---|---|---|---|---|---|---|')
  for (const r of results) {
    const style = Object.entries(r.output).filter(([, v]) => v.score > 0).map(([k, v]) => `${k} ${v.score}`).join('，') || '无'
    lines.push(`| ${r.stage.id} | ${cell(r.stage.name)} | ${tokensOf(r.stage)} | ${r.stage.segments.length} | ${r.suspects.filter(s => s.status === 'infected').length} | ${r.suspects.filter(s => s.status === 'unconfirmed').length} | ${r.suspects.filter(s => s.status === 'suspect').length} | ${style} |`)
  }
  lines.push('', '「只看输出的文风分」是不对照任何输入、只看输出本身得到的分。', '', '## 全部嫌疑与证据', '')
  const withSuspects = results.filter(r => r.suspects.length > 0)
  if (withSuspects.length === 0) lines.push('无。', '')
  for (const r of withSuspects) {
    lines.push(`### ${r.stage.id} ${r.stage.name}`, '')
    for (const s of r.suspects) {
      lines.push(`- **${STATUS[s.status]}｜${s.ruleName}**（\`${s.ruleId}\`）段 \`${s.segmentId}\`，位置 ${s.label}，输入分 ${s.sourceScore.score}，输出分 ${s.outputScore?.score ?? '—'}`, `  - 输入证据：${cell(s.sourceScore.evidence[0] ?? '无')}`, `  - 输出证据：${cell(s.outputScore?.evidence[0] ?? '无')}`, `  - 来源：${cell(originText(run, r.stage, s))}`)
    }
    lines.push('')
  }
  lines.push('## 没遵守的明文要求（逐次）', '')
  let anyViolation = false
  for (const r of results) {
    if (!r.violations?.length) continue
    anyViolation = true
    lines.push(`### ${r.stage.id} ${r.stage.name}`, '')
    for (const v of r.violations) lines.push(`- 要求：${cell(v.rule)}`, `  - 输出：${cell(v.evidence)}`)
    lines.push('')
  }
  if (!anyViolation) lines.push(results.some(r => r.violations !== undefined) ? '没有。' : '没有检查。', '')
  lines.push('## 每次调用里的重复', '')
  let any = false
  for (const r of results) {
    const d = redundancy(r.stage)
    if (d.tokens === 0) continue
    any = true
    lines.push(`- ${r.stage.id} ${r.stage.name}：重复约 ${d.tokens} token。${d.repeated ? `重复最多的一行出现 ${d.repeated.times} 次：“${d.repeated.sample}……”` : ''}${d.dups[0] ? ` 整段重复例：「${d.dups[0].a}」与「${d.dups[0].b}」` : ''}`)
  }
  if (!any) lines.push('没有。')
  lines.push('')
  return lines.join('\n')
}
