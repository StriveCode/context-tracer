/**
 * 追一个词或一句话：它最早出现在哪个环节的哪一段，是外部给的还是某个环节写出来的，之后经过哪些环节到了输出。
 * 纯原文比对，不调模型。实战里定位「系统用语漏进正文」「上游的措辞被下游照搬」靠的就是这个。
 */
import type { Run, Segment, Stage } from './types.ts'

export interface TraceResult {
  term: string
  /** 输入或输出里出现过它的环节数。 */
  touched: number
  first?: { stage: Stage; where: 'input' | 'output'; segment?: Segment; excerpt: string }
  /** 第一个「输入里没有、输出里有」的环节：它是这个词的写出者。没有则说明它是外部带进来的。 */
  author?: { stage: Stage; excerpt: string }
  /** 按环节类型统计。 */
  byType: { type: string; calls: number; inInput: number; inOutput: number; carried: number; authored: number }[]
  /** 它在输入里落在哪些位置（来源 + 位置的前两级），按次数排。 */
  positions: { where: string; count: number }[]
  /** 输出里带着它的环节，按先后，最多 20 个。 */
  outputs: { stage: Stage; excerpt: string; inInput: boolean }[]
}

const SOURCE_NAME: Record<string, string> = { system: '系统指令', instruction: '指令/工具定义', user: '本次任务材料', tool: '工具结果', history: '对话历史', retrieval: '检索素材', example: '示例', upstream: '上游输出', summary: '压缩摘要', other: '其他' }

/** @param term 普通文本按字面找（忽略空白差异）；写成 /…/ 时按正则找。 */
export function matcher(term: string): (text: string) => { index: number; length: number } | undefined {
  const re = /^\/(.+)\/([a-z]*)$/.exec(term)
  if (re) {
    const r = new RegExp(re[1], re[2].replace('g', ''))
    return text => { const m = r.exec(text); return m ? { index: m.index, length: m[0].length } : undefined }
  }
  // 字面量：允许字符之间夹空白（原文里数字两边常带空格，如「第 8 拍」）。
  const escaped = [...term.replace(/\s+/g, '')].map(c => c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s*')
  const r = new RegExp(escaped)
  return text => { const m = r.exec(text); return m ? { index: m.index, length: m[0].length } : undefined }
}

const excerptAt = (text: string, at: { index: number; length: number }) => text.slice(Math.max(0, at.index - 60), at.index + at.length + 60).replace(/\\n|\s+/g, ' ').trim()

export function traceTerm(run: Run, term: string): TraceResult {
  const find = matcher(term)
  const types = new Map<string, TraceResult['byType'][number]>()
  const positions = new Map<string, number>()
  const result: TraceResult = { term, touched: 0, byType: [], positions: [], outputs: [] }
  for (const stage of run.stages) {
    const type = String(stage.meta.purpose ?? stage.name)
    const row = types.get(type) ?? { type, calls: 0, inInput: 0, inOutput: 0, carried: 0, authored: 0 }
    row.calls++
    let firstSeg: { seg: Segment; at: { index: number; length: number } } | undefined
    for (const seg of stage.segments) {
      const at = find(seg.text)
      if (!at) continue
      firstSeg ??= { seg, at }
      const where = `${SOURCE_NAME[seg.source] ?? seg.source}：${seg.label.split(' › ').slice(0, 2).join(' › ').replace(/\[\d+\]/g, '[]')}`
      positions.set(where, (positions.get(where) ?? 0) + 1)
    }
    const outAt = find(stage.output)
    if (firstSeg) row.inInput++
    if (outAt) row.inOutput++
    if (firstSeg && outAt) row.carried++
    if (!firstSeg && outAt) row.authored++
    if (firstSeg || outAt) result.touched++
    if (!result.first && firstSeg) result.first = { stage, where: 'input', segment: firstSeg.seg, excerpt: excerptAt(firstSeg.seg.text, firstSeg.at) }
    if (!result.first && outAt) result.first = { stage, where: 'output', excerpt: excerptAt(stage.output, outAt) }
    if (!result.author && !firstSeg && outAt) result.author = { stage, excerpt: excerptAt(stage.output, outAt) }
    if (outAt && result.outputs.length < 20) result.outputs.push({ stage, excerpt: excerptAt(stage.output, outAt), inInput: Boolean(firstSeg) })
    types.set(type, row)
  }
  result.byType = [...types.values()].filter(r => r.inInput + r.inOutput > 0).sort((a, b) => b.inOutput - a.inOutput || b.inInput - a.inInput)
  result.positions = [...positions.entries()].map(([where, count]) => ({ where, count })).sort((a, b) => b.count - a.count)
  return result
}

export function renderTrace(run: Run, r: TraceResult): string {
  const lines = [`# 追踪：${r.term}`, '', `运行：\`${run.id}\`，共 ${run.stages.length} 个环节，其中 ${r.touched} 个的输入或输出里有它。`, '']
  if (!r.first) return [...lines, '整份记录里没有找到。注意这是按原文找的：换了说法、被改写过的内容找不到。', ''].join('\n')
  lines.push('## 结论', '')
  const f = r.first
  if (f.where === 'input') {
    const src = f.segment ? `${SOURCE_NAME[f.segment.source] ?? f.segment.source}，位置 ${f.segment.label}，段号 \`${f.segment.id}\`` : ''
    lines.push(`- **源头**：它最早是作为输入出现的，在 ${f.stage.id} ${f.stage.name}（${src}）。在这之前没有任何环节写出过它，所以它是从外部带进来的：${f.segment?.source === 'system' || f.segment?.source === 'instruction' ? '写在指令里' : '在素材或配置里'}。`)
  } else lines.push(`- **源头**：它最早出现在 ${f.stage.id} ${f.stage.name} 的输出里，而这个环节的输入里没有它，所以是这个环节自己写出来的。`)
  lines.push(`  - 原文：……${f.excerpt}……`)
  if (r.author && f.where === 'input') lines.push(`- 另外，${r.author.stage.id} ${r.author.stage.name} 的输入里没有它，输出里却有：这个环节是自己写出来的，不是照着输入抄的。`)
  const carried = r.byType.reduce((n, t) => n + t.carried, 0)
  const outs = r.byType.reduce((n, t) => n + t.inOutput, 0)
  lines.push(`- **传播**：${outs} 个环节的输出里带着它，其中 ${carried} 个是输入里有、输出里也有（照着带下来的）。`, '')
  lines.push('## 各类环节', '', '「带下来」= 输入里有、输出里也有；「自己写出」= 输入里没有、输出里有。', '', '| 环节类型 | 调用次数 | 输入里有 | 输出里有 | 带下来 | 自己写出 |', '|---|---|---|---|---|---|')
  for (const t of r.byType) lines.push(`| ${t.type.replace(/\|/g, '｜')} | ${t.calls} | ${t.inInput} | ${t.inOutput} | ${t.carried} | ${t.authored} |`)
  lines.push('', '## 它在输入里落在哪', '')
  for (const p of r.positions.slice(0, 8)) lines.push(`- ${p.where}：${p.count} 次`)
  lines.push('', '## 输出里带着它的环节', '')
  for (const o of r.outputs) lines.push(`- ${o.stage.id} ${o.stage.name}${o.inInput ? '' : '（输入里没有）'}：……${o.excerpt}……`)
  if (outs > r.outputs.length) lines.push(`- ……另有 ${outs - r.outputs.length} 个。`)
  lines.push('', '这是按原文找的：换了说法、被改写过的内容找不到。', '')
  return lines.join('\n')
}

/** 查看一个环节：段的清单，或某一段的原文，或一句话落在哪些段里。给核实某条发现用。 */
export function renderInspect(run: Run, stageId: string, opts: { segmentId?: string; find?: string; max?: number }): string {
  const stage = run.stages.find(s => s.id === stageId)
  if (!stage) throw new Error(`没有这个环节：${stageId}`)
  const max = opts.max ?? 2500
  const clip = (t: string) => (t.length > max ? `${t.slice(0, max)}\n……（共 ${t.length} 字，只显示前 ${max} 字；用 --max 调整）` : t)
  const lines = [`# ${stage.id} ${stage.name}`, '']
  if (opts.find) {
    const find = matcher(opts.find)
    const segs = stage.segments.filter(g => find(g.text))
    const outAt = find(stage.output)
    lines.push(`查找：${opts.find}`, '', `- 输出里：${outAt ? `有。……${excerptAt(stage.output, outAt)}……` : '没有'}`, `- 输入里：${segs.length ? `${segs.length} 段有` : '没有'}`)
    for (const g of segs.slice(0, 12)) lines.push(`  - \`${g.id}\`（${SOURCE_NAME[g.source] ?? g.source}，${g.label}）：……${excerptAt(g.text, find(g.text)!)}……`)
    lines.push('')
    return lines.join('\n')
  }
  if (opts.segmentId) {
    const seg = stage.segments.find(g => g.id === opts.segmentId)
    if (!seg) throw new Error(`环节 ${stageId} 里没有段 ${opts.segmentId}`)
    lines.push(`## 段 ${seg.id}`, '', `来源：${SOURCE_NAME[seg.source] ?? seg.source}；位置：${seg.label}；${seg.text.length} 字`, '', '```', clip(seg.text), '```', '')
    return lines.join('\n')
  }
  lines.push(`共 ${stage.segments.length} 段输入。`, '', '| 段号 | 来源 | 字数 | 位置 |', '|---|---|---|---|')
  for (const g of stage.segments) lines.push(`| ${g.id} | ${SOURCE_NAME[g.source] ?? g.source} | ${g.text.length} | ${g.label.replace(/\|/g, '｜').slice(0, 80)} |`)
  lines.push('', '## 输出', '', '```', clip(stage.output), '```', '')
  return lines.join('\n')
}
