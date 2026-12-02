/** 来源追踪：一段嫌疑输入里的文字，最早是哪个环节写出来的。靠原文比对，不调模型。 */

import { unitsOf } from './edges.ts'
import { containment, grams } from './text.ts'
import type { Run, Segment } from './types.ts'

export interface SegmentOrigin {
  /** produced：某个上游环节的输出里有这段文字；given：没有任何上游环节写出过它，是外部给的材料。 */
  kind: 'produced' | 'given'
  /** produced 时是最早写出它的环节；given 时是它最早作为输入出现的环节。 */
  stageId: string
  /** quote：按证据原句逐字找到的；overlap：证据原句找不到，按整段内容重合度找到的。 */
  by: 'quote' | 'overlap'
  /** given 且这段文字是经某个上游环节的输出原样转述过来的：那个环节的编号。 */
  relay?: string
}

const squash = (t: string) => t.replace(/\s+/g, '').replace(/…$/, '')
const MIN_QUOTE = 8
const MIN_CONTAINMENT = 0.8

/**
 * @param stageIndex 嫌疑段所在环节在 run.stages 里的下标。
 * @param evidence 评审或词句规则给出的证据原句；能在段里逐字找到时按它追，否则按整段追。
 */
export function originOf(run: Run, stageIndex: number, seg: Segment, evidence: string | undefined): SegmentOrigin {
  const earlier = run.stages.slice(0, stageIndex)
  const needle = evidence ? squash(evidence) : ''
  if (needle.length >= MIN_QUOTE && squash(seg.text).includes(needle)) {
    const producer = earlier.find(s => squash(s.output).includes(needle))
    const first = earlier.find(s => s.segments.some(g => g.source !== 'system' && squash(g.text).includes(needle)))
    // 上游环节的输出里有这句话，但它的输入里也有：它只是原样转述，真正的源头是更早带进来的外部材料。
    if (producer && first && earlier.indexOf(first) <= earlier.indexOf(producer)) return { kind: 'given', stageId: first.id, by: 'quote', relay: producer.id }
    if (producer) return { kind: 'produced', stageId: producer.id, by: 'quote' }
    return { kind: 'given', stageId: first?.id ?? run.stages[stageIndex].id, by: 'quote' }
  }
  const units = unitsOf(seg.text).map(u => grams(u)).filter(g => g.size > 0)
  if (units.length > 0) {
    for (const s of earlier) {
      const out = grams(s.output)
      if (out.size > 0 && units.some(u => containment(u, out) >= MIN_CONTAINMENT)) return { kind: 'produced', stageId: s.id, by: 'overlap' }
    }
  }
  const whole = squash(seg.text)
  const first = earlier.find(s => s.segments.some(g => g.source !== 'system' && squash(g.text) === whole))
  return { kind: 'given', stageId: first?.id ?? run.stages[stageIndex].id, by: 'overlap' }
}
