/**
 * 消融：确认某个输入段是不是输出症状的原因。
 * 三组各重发 k 次：B 原请求；D 删掉嫌疑段；U 删掉一个无关段（对照）。
 * 比的是「出症状的输出占比」（评审分达到 2 的比例）。单看均分在 k 小的时候不可靠（实测）。
 */

import { dutyOf, effectScores, exampleOverlap, HIT, materialOf, scoreOutputs, type DetectOptions } from './detect.ts'
import { editRequest } from './edit.ts'
import { send } from './llm.ts'
import { estimateTokens } from './text.ts'
import type { PollutionRule, Segment, Stage } from './types.ts'

export type Verdict = 'confirmed' | 'not-confirmed' | 'unstable' | 'nonspecific'

export interface AblationResult {
  verdict: Verdict
  k: number
  /** 各组每份输出的症状分。 */
  scores: { B: number[]; D: number[]; U: number[] }
  /** 各组出症状的比例，0–1。 */
  rates: { B: number; D: number; U: number | undefined }
  control: Segment | undefined
  samples: { B: string; D: string }
}

/** 占比至少降这么多才算确认。 */
export const DROP = 0.5

const rate = (x: number[]) => x.filter(v => v >= HIT).length / x.length

/** 选一个对照段：同环节里能改、不是指令、长度和嫌疑段最接近、且不在排除名单里的段。 */
export function pickControl(stage: Stage, target: Segment, exclude: Set<string>): Segment | undefined {
  const size = estimateTokens(target.text)
  return stage.segments
    .filter(s => s.id !== target.id && s.ref && s.source !== 'system' && !exclude.has(s.id) && editRequest(stage.request!, s.ref, null) !== undefined)
    .sort((a, b) => Math.abs(estimateTokens(a.text) - size) - Math.abs(estimateTokens(b.text) - size))[0]
}

/**
 * @param exclude 不能当对照的段号（其他嫌疑段）。
 * @param onProgress 每完成一次重发调用一次。
 */
export async function ablate(stage: Stage, target: Segment, rule: PollutionRule, opts: DetectOptions & { k?: number; control?: Segment; exclude?: Set<string>; onProgress?: (done: number, total: number) => void } = {}): Promise<AblationResult> {
  if (!stage.request) throw new Error(`${stage.id} 没有记录请求体，不能重发`)
  if (!target.ref) throw new Error(`段 ${target.id} 不能单独删除（工具定义或仅入参的段）`)
  const k = opts.k ?? 10
  const deleted = editRequest(stage.request, target.ref, null)
  if (!deleted) throw new Error(`段 ${target.id} 是若干小字段合并成的，不能单独删除`)
  const control = opts.control ?? pickControl(stage, target, opts.exclude ?? new Set())
  const withoutControl = control?.ref ? editRequest(stage.request, control.ref, null) : undefined
  const total = k * (withoutControl ? 3 : 2)
  let done = 0
  const resend = (body: Record<string, any>, group: string) => Promise.all(Array.from({ length: k }, async (_, i) => {
    const r = await send(body, { nonce: `ablate-${group}-${i}`, cacheDir: opts.cacheDir })
    opts.onProgress?.(++done, total)
    return r.output
  }))
  const [B, D, U] = await Promise.all([resend(stage.request, 'B'), resend(deleted, 'D'), withoutControl ? resend(withoutControl, 'U') : Promise.resolve([] as string[])])
  const outputs = [...B, ...D, ...U]
  const duty = dutyOf(stage)
  let all: number[]
  // 关系类症状始终对照原嫌疑段的文字来判，即使这份输出来自删掉它之后的请求。
  if (rule.relation) all = (await effectScores(duty, rule, target.text, outputs, opts)).map(s => s.score)
  else if (rule.detect.includes('overlap') && !rule.detect.includes('judge')) all = outputs.map(o => exampleOverlap(target.text, o, materialOf(stage))?.score ?? 0)
  else all = (await scoreOutputs(duty, outputs, [rule], { ...opts, useJudge: true })).map(s => s[rule.id]?.score ?? 0)
  const scores = { B: all.slice(0, k), D: all.slice(k, 2 * k), U: all.slice(2 * k) }
  const rates = { B: rate(scores.B), D: rate(scores.D), U: scores.U.length ? rate(scores.U) : undefined }
  let verdict: Verdict
  if (rates.B < DROP) verdict = 'unstable'
  else if (rates.B - rates.D < DROP) verdict = 'not-confirmed'
  else if (rates.U !== undefined && rates.B - rates.U >= DROP) verdict = 'nonspecific'
  else verdict = 'confirmed'
  return { verdict, k, scores, rates, control, samples: { B: B[scores.B.findIndex(s => s >= HIT)] ?? B[0], D: D[0] } }
}

const pct = (v: number | undefined) => (v === undefined ? '—' : `${Math.round(v * 100)}%`)

export function renderAblation(stage: Stage, target: Segment, rule: PollutionRule, r: AblationResult, info: { calls: number; cachedHits: number } = { calls: 0, cachedHits: 0 }): string {
  const text = {
    confirmed: `**确认。** 删掉这段后，出症状的输出从 ${pct(r.rates.B)} 降到 ${pct(r.rates.D)}${r.rates.U === undefined ? '' : `；删掉无关段后仍是 ${pct(r.rates.U)}`}。这段是这个环节出现「${rule.name}」的原因。`,
    'not-confirmed': `**没有确认。** 删掉这段后，出症状的输出是 ${pct(r.rates.D)}，原样重发是 ${pct(r.rates.B)}，降幅不到 ${DROP * 100} 个点。症状不是这段单独造成的。`,
    unstable: `**无法判断。** 原请求原样重发 ${r.k} 次，只有 ${pct(r.rates.B)} 出症状。原输出里的症状不稳定出现，没有可供对比的基线。`,
    nonspecific: `**没有确认。** 删掉这段后占比降到 ${pct(r.rates.D)}，但删掉一个无关段也降到 ${pct(r.rates.U)}。占比下降不是这段特有的，可能只是输入变短的效果。`,
  }[r.verdict]
  const lines = [
    '# 消融报告', '',
    `环节 ${stage.id} ${stage.name}，嫌疑段 ${target.id}「${target.label}」，污染类型：${rule.name}（${rule.id}）。`, '',
    '## 结论', '', text, '',
    '注意两点：', '',
    `- 删的是整个段 ${target.id}（约 ${estimateTokens(target.text)} token），不是段里的某一句。结论只能落到「这一段」；段里具体哪句话起作用，要结合诊断报告的输入证据判断。`,
    '- D 组的输出不等于「修好后的正常输出」：段被整个删掉后，输出可能缺内容。症状分只评这一类污染的症状有没有出现，不评输出整体好坏。', '',
    '## 数据', '',
    `每组重发 ${r.k} 次。症状分由评审模型对照嫌疑段原文给出（0–3，达到 2 算出症状），评的是「${rule.name}」这一类症状。组名：B 是基线，D 是删嫌疑段，U 是删无关段。无关段取同一环节里能单独删除、不是指令、长度与嫌疑段最接近的一段。`,
    info.cachedHits ? `本次新发模型调用 ${info.calls} 次，另有 ${info.cachedHits} 次取自本地缓存（同样的请求此前发过，结果直接复用）。缓存里的每一次重发当时都是独立发出的。要全部重新发，换一个 TRACER_CACHE_DIR 或不设它。` : `本次新发模型调用 ${info.calls} 次。`, '',
    '| 组 | 做法 | 出症状占比 | 各次症状分 |', '|---|---|---|---|',
    `| B | 原请求原样重发 | ${pct(r.rates.B)} | ${r.scores.B.join(' ')} |`,
    `| D | 删掉嫌疑段 ${target.id} | ${pct(r.rates.D)} | ${r.scores.D.join(' ')} |`,
    r.control && r.scores.U.length ? `| U | 删掉无关段 ${r.control.id}「${r.control.label.replace(/\|/g, '｜')}」 | ${pct(r.rates.U)} | ${r.scores.U.join(' ')} |` : '| U | 没有找到可删的无关段，未做对照 | — | — |',
    '',
    `判定规则：B 组占比不到 ${DROP * 100}% 时无法判断；D 组比 B 组低 ${DROP * 100} 个点以上、且 U 组没有同样下降，才算确认。`, '',
    '## 输出样例', '', '原请求重发的一份输出（开头 400 字）：', '', '```', r.samples.B.slice(0, 400), '```', '', '删掉嫌疑段后的一份输出（开头 400 字）：', '', '```', r.samples.D.slice(0, 400), '```', '',
  ]
  return lines.join('\n')
}
