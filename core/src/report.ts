/** 把一次诊断写成 Markdown 报告。结论在前，细节在后。 */

import type { RuleScore, Suspect } from './detect.ts'
import { originOf } from './origin.ts'
import { containment, estimateTokens, grams } from './text.ts'
import type { Run, Stage } from './types.ts'

export interface StageResult {
  stage: Stage
  output: Record<string, RuleScore>
  suspects: Suspect[]
}

const STATUS = { infected: '已传染', unconfirmed: '待核实', suspect: '嫌疑' }
const cell = (t: string) => t.replace(/\|/g, '｜').replace(/\s+/g, ' ')

/** 同一环节内几乎相同的大段（重合 90% 以上，且不小于 100 token）。 */
function duplicates(stage: Stage): string[] {
  const out: string[] = []
  const big = stage.segments.filter(s => estimateTokens(s.text) >= 100).map(s => ({ s, g: grams(s.text) }))
  for (let i = 0; i < big.length; i++) {
    for (let j = 0; j < i; j++) {
      if (containment(big[i].g, big[j].g) >= 0.9 && containment(big[j].g, big[i].g) >= 0.9) {
        out.push(`「${big[i].s.label}」与「${big[j].s.label}」内容相同，约 ${estimateTokens(big[i].s.text)} token`)
        break
      }
    }
  }
  return out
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

export function renderReport(run: Run, results: StageResult[], info: { judged: boolean; calls: number; cachedHits?: number; inputTokens: number; outputTokens: number; unpaired?: number; badLines?: number; judgeMissed?: number; unsupportedOps?: number; noRequest?: boolean; preflight?: boolean; failed?: { stage: string; error: string }[] }): string {
  const lines: string[] = []
  // 同一环节同一类污染常有多段命中（长段细切后尤其如此），结论里合成一处，以分数最高的那段为代表。
  const groupsOf = (status: Suspect['status']) => results.flatMap(r => {
    const byRule = new Map<string, Suspect[]>()
    for (const s of r.suspects) if (s.status === status) byRule.set(s.ruleId, [...(byRule.get(s.ruleId) ?? []), s])
    return [...byRule.values()].map(list => ({ r, s: list[0], more: list.length - 1 }))
  })
  const infected = groupsOf('infected')
  lines.push('# 上下文诊断报告', '', `运行：\`${run.id}\`，共 ${run.stages.length} 个环节（每个环节是一次模型调用）。`, '')
  lines.push('## 结论', '')
  if (infected.length === 0) lines.push(info.judged ? '没有发现「输入段和输出都命中」的污染。下面的嫌疑清单只是输入段单方面命中。' : '只跑了本地检测（词句、重合度），没有发现已传染的污染。关系类污染未检查，见文末。')
  else {
    const first = infected[0]
    lines.push(`最早出症状的环节是 **${first.r.stage.id} ${first.r.stage.name}**。共 ${infected.length} 处「已传染」（同一环节的同一类污染算一处），${infected.length > 5 ? '下面按环节先后列出前 5 处，全部见「嫌疑清单」' : '按环节先后列在下面'}。`, '')
    for (const { r, s, more } of infected.slice(0, 5)) {
      lines.push(`- ${r.stage.id} ${r.stage.name}：${s.ruleName}（${s.ruleId}），源头段「${s.label}」（段号 ${s.segmentId}）${more > 0 ? `，同环节另有 ${more} 段同类命中` : ''}。`, `  - 输入证据：${cell(s.sourceScore.evidence[0] ?? '无')}`, `  - 输出证据：${cell(s.outputScore?.evidence[0] ?? '无')}`, `  - 来源：${cell(originText(run, r.stage, s))}`)
    }
    lines.push('', '以上是相关性，不是因果，也可能是误报。逐条对照证据判断；要确认某一处，对它做消融。各栏的含义见文末「怎么读」。')
  }
  const unconfirmed = groupsOf('unconfirmed').map(({ r, s }) => `${r.stage.id}（${s.ruleName}）`)
  if (unconfirmed.length > 0) lines.push('', `另有 ${unconfirmed.length} 处「待核实」：${unconfirmed.slice(0, 8).join('、')}${unconfirmed.length > 8 ? ' 等' : ''}。它们两头都命中，但评审缺少判断依据，没有算进结论；见「嫌疑清单」。`)
  let argOnly = 0
  lines.push('', '## 各环节概览', '', '| 环节 | 名称 | 输入约 token | 段数 | 已传染 | 待核实 | 嫌疑 | 只看输出的文风分 |', '|---|---|---|---|---|---|---|---|')
  for (const r of results) {
    const tokens = r.stage.segments.reduce((n, s) => n + estimateTokens(s.text), 0)
    const style = Object.entries(r.output).filter(([, v]) => v.score > 0).map(([k, v]) => `${k} ${v.score}`).join('，') || '无'
    if (r.stage.meta.argOnly) argOnly++
    lines.push(`| ${r.stage.id} | ${cell(r.stage.name)} | ${tokens} | ${r.stage.segments.length} | ${r.suspects.filter(s => s.status === 'infected').length} | ${r.suspects.filter(s => s.status === 'unconfirmed').length} | ${r.suspects.filter(s => s.status === 'suspect').length} | ${style} |`)
  }
  lines.push('', '## 嫌疑清单', '')
  const withSuspects = results.filter(r => r.suspects.length > 0)
  if (withSuspects.length === 0) lines.push('无。')
  for (const r of withSuspects) {
    lines.push(`### ${r.stage.id} ${r.stage.name}`, '', '| 状态 | 污染类型 | 输入段 | 段号 | 输入分 | 输出分 | 输入证据 | 输出证据 | 来源 |', '|---|---|---|---|---|---|---|---|---|')
    for (const s of r.suspects.slice(0, 12)) {
      lines.push(`| ${STATUS[s.status]} | ${s.ruleName} | ${cell(s.label)} | ${s.segmentId} | ${s.sourceScore.score} | ${s.outputScore?.score ?? '—'} | ${cell(s.sourceScore.evidence[0] ?? '')} | ${cell(s.outputScore?.evidence[0] ?? '')} | ${cell(originText(run, r.stage, s))} |`)
    }
    lines.push('')
  }
  lines.push('## 冗余', '')
  const dups = results.flatMap(r => {
    const d = duplicates(r.stage)
    if (d.length === 0) return []
    const tokens = d.reduce((n, x) => n + Number(/约 (\d+) token/.exec(x)?.[1] ?? 0), 0)
    return [`- ${r.stage.id} ${r.stage.name}：${d.length} 处重复，合计约 ${tokens} token。例：${d[0]}`]
  })
  lines.push(dups.length ? dups.join('\n') : '没有发现同一环节内重复的大段。')
  lines.push('', '是否「稀释了核心指令」本报告不下结论：它取决于哪些是核心要求，需要你指认后做消融。', '')
  lines.push('## 没有检查的', '')
  if (!info.judged) lines.push('- 没有配置模型接口，评审类检测全部跳过：指令冲突、上游结论未验证等没有检查；AI 味只按词句匹配。')
  if (info.unpaired) lines.push(`- ${info.unpaired} 个请求在轨迹里没有配到回复，这些环节无法判断是否传染。`)
  if (info.badLines) lines.push(`- 轨迹里有 ${info.badLines} 行不是合法 JSON，已跳过；文件可能被截断。`)
  if (info.judgeMissed) lines.push(`- ${info.judgeMissed} 个输入段评审没有返回分数（补评一次后仍然没有），这些段没有检查。`)
  if (info.unsupportedOps) lines.push(`- 会话里有 ${info.unsupportedOps} 处对话改写（如上下文压缩），这里只按追加重放日志，重建出的输入可能和当时真实发出的请求有出入。`)
  for (const f of info.failed ?? []) lines.push(`- ${f.stage} 检测失败，没有结果：${f.error}`)
  if (info.noRequest) lines.push('- 这是从会话日志重建的输入，没有当时发出的原始请求体，所以不支持消融；所有「已传染」都只是相关性。', '')
  else lines.push('- 没有做消融重跑，所有「已传染」都只是相关性。要确认某一处，用 cli.ts 的 ablate 子命令（`ablate <轨迹> --segment <段号> --rule <类型 id> --out <目录>`），它把该环节重发 30 次、再评审 30 次，共约 60 次模型调用；结果另写一份消融报告，不会更新本报告。', argOnly ? `- ${argOnly} 个环节（名称带「仅入参」）没有记录请求体：能看它的入参和输出，看不到实际的提示词，也不能做消融。` : '- 轨迹里没有发现缺请求体的模型步骤。', '')
  lines.push('## 怎么读', '',
    '- **环节**：一次模型调用，按发生先后排列。名称带「仅入参」的环节，轨迹里没有记录实际发给模型的请求，只有该步骤的入参和输出。',
    '- **段**：送进这次调用的一段输入。「输入段」一栏是它在请求里的位置，「段号」用于消融。',
    '- **分数**：0 到 3。0 没有，1 有迹象但不确定，2 明确存在，3 严重。达到 2 算命中。「输入分」是这段输入像不像污染源，「输出分」是输出有没有对应症状。',
    '- **已传染**：输入段和输出都命中。这是相关性：评审不了解业务，会把按设计应有的内容当成问题。',
    '- **待核实**：两头都命中，但评审缺少判断依据。两种情况：这类污染在定义里标了只报待核实（如示例照抄，只能看出原文重合，看不出该不该重合）；或者环节是「仅入参」的，看不到它的提示词。',
    '- **嫌疑**：只有输入段命中，输出没有对应症状。',
    '- **来源**：这段文字最早从哪来，由哪个上游环节写出，还是外部给的材料。靠原文逐字比对，改写过的内容追不到。它不证明较晚环节的症状是较早环节传下来的。',
    '- **只看输出的文风分**：不对照任何输入、只看输出本身得到的分。',
    '- 同一段文字（例如每轮都带着的背景资料）会在多个环节重复命中，嫌疑清单里逐环节各列一行。', '')
  if (info.judged) lines.push(`本次诊断新发模型调用 ${info.calls} 次${info.preflight ? '（含 1 次接口可用性检查）' : ''}，输入约 ${info.inputTokens} token，输出约 ${info.outputTokens} token。${info.cachedHits ? `另有 ${info.cachedHits} 次直接取自本地缓存（TRACER_CACHE_DIR），没有重新调用。` : ''}`, '')
  return lines.join('\n')
}
