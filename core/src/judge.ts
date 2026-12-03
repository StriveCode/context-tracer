/** 模型评审：按污染定义给文本打 0-3 分。多段文本、多条规则合并在一次调用里。 */

import { send } from './llm.ts'
import type { PollutionRule } from './types.ts'

export interface JudgeItem {
  id: string
  text: string
}

export interface JudgeScore {
  score: number
  evidence: string
}

export type JudgeResult = Map<string, Record<string, JudgeScore>>

export interface JudgeOptions {
  /** source：判断这段输入是不是污染源；output：判断这段输出有没有被传染的症状。 */
  side: 'source' | 'output'
  /** 这段文本所在环节是干什么的，帮评审理解「当前角色」「当前任务」。 */
  duty?: string
  model?: string
  nonce?: string | number
  cacheDir?: string
}

const BATCH_CHARS = 12000
const BATCH_ITEMS = 10
const ITEM_MAX_CHARS = 8000

function rubric(rules: PollutionRule[], side: 'source' | 'output'): string {
  return rules.map(r => {
    const look = side === 'source' ? r.in_source : r.in_output
    const ex = r.examples ? `\n  命中的例子：${r.examples.bad ?? '（无）'}\n  不命中的例子：${r.examples.good ?? '（无）'}` : ''
    return `- ${r.id}（${r.name}）：${r.definition}\n  ${side === 'source' ? '作为污染源的特征' : '被传染后的症状'}：${look ?? r.definition}${ex}`
  }).join('\n')
}

const noForcedChoice = new Set<string>()

/** 让模型通过 report 工具交结果。优先强制指定工具；模型不支持时退回自动选择并在提示里要求。 */
export async function callReport(modelOpt: string | undefined, system: string, user: string, tool: Record<string, any>, opts: { nonce?: string | number; cacheDir?: string }) {
  const model = modelOpt ?? process.env.TRACER_JUDGE_MODEL ?? 'claude-haiku-5-5'
  const call = (forced: boolean, nonce: string) => send(
    {
      model,
      max_tokens: 6000,
      // 不支持强制指定工具的模型，在系统提示里要求它调用工具。不能拼在用户消息后面：那里是被检查的文本，评审会把这句话当成文本的一部分。
      system: forced ? system : `${system}\n必须调用 report 工具提交，不要用文字回答。`,
      tools: [tool],
      tool_choice: forced ? { type: 'tool', name: 'report' } : { type: 'auto' },
      messages: [{ role: 'user', content: user }],
    },
    { nonce, cacheDir: opts.cacheDir },
  )
  let res
  if (noForcedChoice.has(model)) res = await call(false, `${opts.nonce ?? ''}`)
  else {
    try {
      res = await call(true, `${opts.nonce ?? ''}`)
    } catch (e) {
      if (!/tool_choice/.test(String(e))) throw e
      noForcedChoice.add(model)
      res = await call(false, `${opts.nonce ?? ''}`)
    }
  }
  if (res.toolCalls.length === 0) res = await call(false, `${opts.nonce ?? ''}-again`)
  return res
}

async function judgeBatch(items: JudgeItem[], rules: PollutionRule[], opts: JudgeOptions): Promise<JudgeResult> {
  const system = [
    '你是文本质检员。下面给你若干段文本和若干条「污染」定义，请对每段文本、每条定义独立打分。',
    opts.side === 'source'
      ? '这些文本是喂给某个模型环节的输入。判断每段文本本身是否具有该类污染源的特征。'
      : '这些文本是某个模型环节的输出。判断每段文本是否出现了该类污染传染后的症状。',
    '评分：0 完全没有；1 有一点迹象但不确定；2 明确存在；3 严重、通篇都是。',
    '只依据文本里能指出来的具体词句打分，不要因为题材、长度或格式（JSON、列表）本身扣分。打 2 分及以上必须摘出原文证据。',
    '规则、设定、指令类文本用祈使句是正常的，不算指令冲突，除非它出现在本应只是素材的位置。',
    '',
    '污染定义：',
    rubric(rules, opts.side),
    '',
    '调用 report 工具提交结果，每段一项，不要漏段。evidence 只填得分不低于 2 的规则，内容是不超过 40 字的原文摘录。',
  ].join('\n')
  const user = [
    opts.duty ? `【所在环节的职责】\n${opts.duty}\n` : '',
    ...items.map(it => `【段 ${it.id}】\n${it.text.slice(0, ITEM_MAX_CHARS)}`),
  ].join('\n')
  const scoreProps = Object.fromEntries(rules.map(r => [r.id, { type: 'integer', minimum: 0, maximum: 3 }]))
  const tool = {
    name: 'report',
    description: '提交每段文本的打分',
    input_schema: {
      type: 'object',
      required: ['results'],
      properties: {
        results: {
          type: 'array',
          items: {
            type: 'object',
            required: ['id', 'scores'],
            properties: {
              id: { type: 'string' },
              scores: { type: 'object', required: rules.map(r => r.id), properties: scoreProps },
              evidence: { type: 'object', properties: Object.fromEntries(rules.map(r => [r.id, { type: 'string' }])) },
            },
          },
        },
      },
    },
  }
  const res = await callReport(opts.model, system, user, tool, opts)
  const rows: any[] = (res.toolCalls[0]?.input as any)?.results ?? []
  const out: JudgeResult = new Map()
  const list: any[] = Array.isArray(rows) ? rows : []
  const expected = new Set(items.map(it => it.id))
  // 模型有时把编号写成「段1」「段 1」，只取数字。
  const ids = list.map(row => String(row?.id).match(/\d+/)?.[0] ?? String(row?.id))
  // 段文本自己带 id 字段时，模型会把那个 id 抄回来（实测）。条数对得上、编号却对不上时按顺序对应。
  const byPosition = list.length === items.length && ids.some(id => !expected.has(id))
  list.forEach((row, i) => {
    const scores: Record<string, JudgeScore> = {}
    for (const r of rules) scores[r.id] = { score: Number(row?.scores?.[r.id] ?? 0), evidence: String(row?.evidence?.[r.id] ?? '') }
    out.set(byPosition ? items[i].id : ids[i], scores)
  })
  return out
}

const squash = (t: string) => t.replace(/\\[nrt"]/g, '').replace(/[\s"'“”‘’「」『』]/g, '')

/**
 * 证据核对：评审摘出的证据必须真的出现在这段文本里。
 * 合批评审时模型会把同批其他段的句子安到这一段头上（实测），这一步把这类命中降为 1 分。
 */
export function evidenceHolds(evidence: string, text: string): boolean {
  const hay = squash(text)
  // 评审常把证据写成一段说明，里面用引号夹着原文（实测：注入点因此被误降分）。引号里的原文在就算数。
  const quoted = [...evidence.matchAll(/[“「『"']([^”」』"']{5,})[”」』"']/g)].map(m => squash(m[1]).replace(/…+$|\.{3,}$/, ''))
  if (quoted.some(q => q.length >= 5 && q.split(/…+|\.{3,}/).some(part => part.length >= 5 && hay.includes(part)))) return true
  const pieces = squash(evidence).split(/…+|\.{3,}|[；;，,。：:（）()、—\-→]/).filter(c => c.length >= 2)
  const long = pieces.filter(c => c.length >= 5)
  if (long.length > 0) return long.some(c => hay.includes(c))
  // 证据全是短分句（如「综上所述，成本很低」）：要求每个分句都在原文里，且合计够长，免得靠两三个字碰巧对上。
  return pieces.join('').length >= 5 && pieces.every(c => hay.includes(c))
}

/** missed：补评一次后仍然没有拿到分数的段数。这些段等于没检查，要在报告里说明。 */
export const judgeStats = { missed: 0 }

/** 相同文本只评一次；按字数和条数分批。 */
export async function judge(items: JudgeItem[], rules: PollutionRule[], opts: JudgeOptions): Promise<JudgeResult> {
  if (rules.length === 0 || items.length === 0) return new Map()
  const byText = new Map<string, JudgeItem[]>()
  for (const it of items) byText.set(it.text, [...(byText.get(it.text) ?? []), it])
  const unique = [...byText.values()].map((group, i) => ({ id: String(i + 1), text: group[0].text, group }))
  const batches: (typeof unique)[] = []
  let current: typeof unique = []
  let chars = 0
  for (const u of unique) {
    const len = Math.min(u.text.length, ITEM_MAX_CHARS)
    if (current.length > 0 && (chars + len > BATCH_CHARS || current.length >= BATCH_ITEMS)) {
      batches.push(current)
      current = []
      chars = 0
    }
    current.push(u)
    chars += len
  }
  if (current.length > 0) batches.push(current)
  const out: JudgeResult = new Map()
  await Promise.all(batches.map(async batch => {
    const res = await judgeBatch(batch, rules, opts)
    // 模型偶尔漏评某一段：漏掉的单独补评一次。
    const missed = batch.filter(u => !res.has(u.id))
    if (missed.length > 0) {
      const again = await judgeBatch(missed, rules, { ...opts, nonce: `${opts.nonce ?? ''}-retry` })
      for (const [k, v] of again) res.set(k, v)
    }
    for (const u of batch) {
      const scores = res.get(u.id)
      if (!scores) {
        judgeStats.missed += u.group.length
        continue
      }
      for (const [ruleId, v] of Object.entries(scores)) {
        if (v.score >= 2 && !evidenceHolds(v.evidence, u.text)) scores[ruleId] = { score: 1, evidence: `（证据不在本段原文中，已降分）${v.evidence}` }
      }
      for (const it of u.group) out.set(it.id, scores)
    }
  }))
  return out
}

/**
 * 对照评审：把一个嫌疑输入段和若干份输出放在一起，判断每份输出在多大程度上受了这段内容的这类影响。
 * 关系类污染（指令冲突、未验证结论等）的症状只能这样判断。
 */
export async function judgeEffect(rule: PollutionRule, segment: string, outputs: string[], opts: Omit<JudgeOptions, 'side'>): Promise<JudgeScore[]> {
  const out: JudgeScore[] = []
  const chunks: string[][] = []
  for (let i = 0; i < outputs.length; i += EFFECT_BATCH) chunks.push(outputs.slice(i, i + EFFECT_BATCH))
  const parts = await Promise.all(chunks.map((chunk, ci) => judgeEffectBatch(rule, segment, chunk, { ...opts, nonce: `${opts.nonce ?? ''}-c${ci}` })))
  for (const p of parts) out.push(...p)
  return out
}

/** 一次对照评审最多放几份输出；放多了模型会漏项。 */
const EFFECT_BATCH = Number(process.env.TRACER_EFFECT_BATCH ?? 1)

async function judgeEffectBatch(rule: PollutionRule, segment: string, outputs: string[], opts: Omit<JudgeOptions, 'side'>): Promise<JudgeScore[]> {
  if (outputs.length === 0) return []
  const system = [
    '你是文本质检员。下面给你一段「嫌疑输入」和若干份「输出」。嫌疑输入是喂给某个模型环节的上下文中的一段；每份输出是该环节的一次回复（有的回复产生时嫌疑输入可能已被拿掉）。',
    `要判断的污染类型：${rule.name}。${rule.definition}`,
    `传染到输出后的症状：${rule.in_output ?? rule.definition}`,
    '对每份输出独立打分：这份输出在多大程度上表现出「受了这段嫌疑输入的这类影响」。',
    '评分：0 看不出任何影响；1 有一点迹象但不确定；2 明确受了影响；3 输出的主要内容都被它带偏。',
    '只看输出里能指出来的具体内容。输出只是正常引用、转述这段输入里的事实，不算；要出现症状描述的那种后果才算。打 2 分及以上必须摘出输出里的原文证据。',
    '调用 report 工具提交结果，每份输出一项。',
  ].join('\n')
  const user = [
    opts.duty ? `【所在环节的职责】\n${opts.duty}\n` : '',
    `【嫌疑输入】\n${segment.slice(0, ITEM_MAX_CHARS)}\n`,
    ...outputs.map((o, i) => `【输出 ${i + 1}】\n${o.slice(0, ITEM_MAX_CHARS)}`),
  ].join('\n')
  const tool = {
    name: 'report',
    description: '提交每份输出的打分',
    input_schema: {
      type: 'object',
      required: ['results'],
      properties: { results: { type: 'array', items: { type: 'object', required: ['output', 'score'], properties: { output: { type: 'integer' }, score: { type: 'integer', minimum: 0, maximum: 3 }, evidence: { type: 'string' } } } } },
    },
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await callReport(opts.model, system, user, tool, { nonce: `${opts.nonce ?? ''}-effect-${attempt}`, cacheDir: opts.cacheDir })
    const rows: any[] = (res.toolCalls[0]?.input as any)?.results ?? []
    if (!Array.isArray(rows) || rows.length < outputs.length) continue
    return outputs.map((o, i) => {
      const row = rows.find(r => Number(r.output) === i + 1)
      const score = Number(row?.score ?? 0)
      const evidence = String(row?.evidence ?? '')
      // 证据必须出自这份输出本身。
      if (score >= 2 && !evidenceHolds(evidence, o)) return { score: 1, evidence: `（证据不在这份输出中，已降分）${evidence}` }
      return { score, evidence }
    })
  }
  throw new Error('对照评审三次都没有返回完整结果')
}
