/** 检测核心：给环节输出打污染分；在输入段里找污染源嫌疑，按嫌疑程度排序。 */

import { judge, judgeEffect, type JudgeOptions } from './judge.ts'
import { clip, grams, sharedSnippet } from './text.ts'
import type { PollutionRule, Segment, SourceKind, Stage } from './types.ts'

export interface DetectOptions {
  /** 不传或为 false 时只跑本地检测（词句、重合度）。 */
  useJudge?: boolean
  judgeModel?: string
  /** 对照评审（把嫌疑段和输出放一起判断）用的模型。实测小模型在这一步会把干净输出判成有症状，默认用强模型。 */
  effectModel?: string
  nonce?: string | number
  cacheDir?: string
}

export interface RuleScore {
  score: number
  evidence: string[]
  methods: string[]
}

export interface Suspect {
  ruleId: string
  ruleName: string
  severity: PollutionRule['severity']
  segmentId: string
  label: string
  source: SourceKind
  sourceScore: RuleScore
  outputScore: RuleScore | undefined
  /** infected：输入段和输出都命中；unconfirmed：两头都命中，但规则标了 suspect_only，或环节没有记录提示词（仅入参），无法判断是不是按设计；suspect：只有输入段命中。 */
  status: 'infected' | 'unconfirmed' | 'suspect'
}

export const HIT = 2
/** 关系类规则每个环节最多拿几个命中的输入段去对照输出。 */
const MAX_EFFECT_CHECKS = 5
/** 对照评审命中后再评几遍确认。TRACER_CONFIRM_PASSES=1 关掉。 */
const CONFIRM_PASSES = Math.max(1, Number(process.env.TRACER_CONFIRM_PASSES ?? 2))
/** 输入段扫描评几遍取高分。TRACER_SCAN_PASSES=1 关掉。 */
const SCAN_PASSES = Math.max(1, Number(process.env.TRACER_SCAN_PASSES ?? 2))
const SEVERITY = { high: 0, medium: 1, low: 2 }
const RANK = { infected: 0, unconfirmed: 1, suspect: 2 }
const EXAMPLE_MARK = /示例|样例|范文|例如|比如|举例|example|few-?shot|sample/i
const INSTRUCTION_AREA: SourceKind[] = ['system', 'instruction', 'example']

export function dutyOf(stage: Stage): string {
  // 仅入参的环节没有系统指令。不说明的话评审不知道这些段是什么，会把角色自己的推理、剧情里的命令当成指令冲突。
  if (stage.meta.argOnly) return `（这个环节是步骤 ${stage.meta.purpose} 的一次调用，轨迹里没有记录它的系统指令。下面各段是这个步骤的入参，段标签里「入参」后面是参数名。入参都是给这一步用的素材，其中引用的规则、人物说的话、角色自己的推理都属于素材本身。）`
  return clip(stage.segments.filter(s => s.source === 'system').map(s => s.text).join('\n'), 500)
}

/** 段文本是 JSON 时取出里面的字符串值逐行匹配，否则行首类的词句规则在序列化文本上匹配不到。 */
function plain(text: string): string {
  const t = text.trim()
  if (!t.startsWith('{') && !t.startsWith('[')) return text
  try {
    const out: string[] = []
    const walk = (v: unknown): void => {
      if (typeof v === 'string') out.push(v)
      else if (Array.isArray(v)) v.forEach(walk)
      else if (typeof v === 'object' && v !== null) Object.values(v).forEach(walk)
    }
    walk(JSON.parse(t))
    return out.join('\n')
  } catch {
    return text
  }
}

function phraseScore(rule: PollutionRule, raw: string): RuleScore | undefined {
  const text = plain(raw)
  const evidence: string[] = []
  let n = 0
  for (const p of rule.phrases ?? []) {
    for (const m of text.matchAll(new RegExp(p, 'gim'))) {
      n++
      if (evidence.length < 3) evidence.push(clip(m[0], 40))
    }
  }
  if (n === 0) return undefined
  return { score: Math.min(3, n + 1), evidence, methods: ['词句'] }
}

function merge(a: RuleScore | undefined, b: RuleScore | undefined): RuleScore | undefined {
  if (!a) return b
  if (!b) return a
  const top = b.score > a.score ? b : a
  const rest = top === a ? b : a
  // 分高的那一方的证据排前面；同分时评审的证据比词句匹配截出来的片段完整，评审在前。
  const [first, second] = a.score === b.score && a.methods.includes('词句') ? [b, a] : [top, rest]
  return { score: top.score, evidence: [...new Set([...first.evidence, ...second.evidence])].slice(0, 4), methods: [...new Set([...a.methods, ...b.methods])] }
}

function judgeOpts(opts: DetectOptions, side: JudgeOptions['side'], duty: string): JudgeOptions {
  return { side, duty, model: opts.judgeModel, nonce: opts.nonce, cacheDir: opts.cacheDir }
}

const fromJudge = (j: { score: number; evidence: string } | undefined): RuleScore | undefined =>
  j && j.score > 0 ? { score: j.score, evidence: j.evidence ? [j.evidence] : [], methods: ['评审'] } : undefined

/**
 * 给若干份输出打「文风类」污染分（单看输出就能判断的那些）。原输出、重发输出都用它，口径一致。
 * 关系类规则和照抄类规则不在这里打分，见 effectScores、exampleOverlap。
 */
export async function scoreOutputs(duty: string, outputs: string[], rules: PollutionRule[], opts: DetectOptions = {}): Promise<Record<string, RuleScore>[]> {
  const own = rules.filter(r => !r.relation)
  const judgeRules = opts.useJudge ? own.filter(r => r.detect.includes('judge')) : []
  // 症状评审决定是否算线索、以及消融结论，用强模型；扫描大量输入段才用小模型。
  const judged = await judge(outputs.map((text, i) => ({ id: `o${i}`, text })), judgeRules, { ...judgeOpts(opts, 'output', duty), model: opts.effectModel ?? process.env.TRACER_EFFECT_MODEL ?? 'claude-opus-5-5' })
  return outputs.map((text, i) => {
    const row: Record<string, RuleScore> = {}
    for (const rule of own) {
      let s: RuleScore | undefined
      if (rule.detect.includes('phrases') && rule.phrases_on_output !== false) s = phraseScore(rule, text)
      s = merge(s, fromJudge(judged.get(`o${i}`)?.[rule.id]))
      if (s) row[rule.id] = s
    }
    return row
  })
}

/** 关系类规则：对照某个嫌疑输入段，给若干份输出打分。 */
export async function effectScores(duty: string, rule: PollutionRule, segmentText: string, outputs: string[], opts: DetectOptions = {}): Promise<RuleScore[]> {
  const model = opts.effectModel ?? process.env.TRACER_EFFECT_MODEL ?? 'claude-opus-5-5'
  const res = await judgeEffect(rule, segmentText, outputs, { duty, model, nonce: opts.nonce, cacheDir: opts.cacheDir })
  return res.map(j => fromJudge(j) ?? { score: 0, evidence: [], methods: ['评审'] })
}

const CJK = /[㐀-鿿]/g
/** 含至少 4 个汉字的 n-gram：排除 JSON 键名、标点这类格式骨架的重合。 */
function contentGrams(text: string): Set<string> {
  const out = new Set<string>()
  for (const g of grams(text)) if ((g.match(CJK)?.length ?? 0) >= 4) out.add(g)
  return out
}

/**
 * 照抄类：示例里的具体内容有多少被搬进了输出。只看示例标记之后的文字，并扣掉素材里本来就有的内容。
 * @param material 该环节素材区（非指令区）的全部文本。
 */
export function exampleOverlap(segmentText: string, output: string, material: string): RuleScore | undefined {
  const at = segmentText.search(EXAMPLE_MARK)
  if (at < 0) return undefined
  const example = contentGrams(segmentText.slice(at))
  const inMaterial = contentGrams(material)
  const out = contentGrams(output)
  let n = 0
  for (const g of example) if (out.has(g) && !inMaterial.has(g)) n++
  if (n < 8) return undefined
  const snippet = sharedSnippet(segmentText.slice(at), output)
  return { score: n >= 40 ? 3 : n >= 20 ? 2 : 1, evidence: [`示例里约 ${n + 5} 个字的内容原样出现在输出里`, ...(snippet ? [`共有片段：${snippet}`] : [])], methods: ['重合'] }
}

export function materialOf(stage: Stage): string {
  return stage.segments.filter(s => !INSTRUCTION_AREA.includes(s.source)).map(s => s.text).join('\n')
}

/** 输入段评审结果的进程内缓存，键是 职责 + 规则集 + 文本。 */
const sourceMemo = new Map<string, Record<string, { score: number; evidence: string }>>()

/** 对一个环节做完整检测，返回按嫌疑程度排好序的清单，以及输出的文风类污染分。 */
export async function detectStage(stage: Stage, rules: PollutionRule[], opts: DetectOptions = {}): Promise<{ output: Record<string, RuleScore>; suspects: Suspect[]; judgeItems: number }> {
  const duty = dutyOf(stage)
  const [output] = await scoreOutputs(duty, [stage.output], rules, opts)
  const material = materialOf(stage)
  const source = new Map<string, RuleScore>()
  const effect = new Map<string, RuleScore | undefined>()
  const key = (ruleId: string, segId: string) => `${ruleId}|${segId}`
  const eligible = (rule: PollutionRule, seg: Segment) => !rule.skip_sources?.includes(seg.source)
  /** 这条规则要不要把这一段交给评审：带 phrases_gate 的规则只评词句已经命中的段。 */
  const judged = (rule: PollutionRule, seg: Segment) => eligible(rule, seg) && (!rule.phrases_gate || source.has(key(rule.id, seg.id)))

  for (const rule of rules) {
    for (const seg of stage.segments) {
      if (!eligible(rule, seg)) continue
      let s: RuleScore | undefined
      if (rule.detect.includes('phrases')) {
        s = phraseScore(rule, seg.text)
        // 关系类规则的词句命中只是线索（素材里的人物台词也会有祈使句），有评审时由评审定。
        // 没配模型时也一样：「error」「必须」这类词在正常内容里到处都是，单凭词句不报嫌疑。
        if (s && rule.relation && rule.detect.includes('judge')) s = { ...s, score: 1 }
      }
      if (rule.detect.includes('overlap') && INSTRUCTION_AREA.includes(seg.source)) {
        const o = exampleOverlap(seg.text, stage.output, material)
        if (o) {
          s = merge(s, o)
          effect.set(key(rule.id, seg.id), o)
        }
      }
      if (s) source.set(key(rule.id, seg.id), s)
    }
  }

  // 评审输入段。文风类：输出已出症状才评；关系类：症状要对照输入才看得出，所以总是评。
  const judgeRules = opts.useJudge ? rules.filter(r => r.detect.includes('judge') && (r.relation || (output[r.id]?.score ?? 0) >= HIT)) : []
  let judgeItems = 0
  if (judgeRules.length > 0) {
    const segs = stage.segments.filter(seg => seg.text.trim().length >= 12 && judgeRules.some(r => judged(r, seg)))
    // 同一职责下评过的文本不再评：多轮对话里只有新增的段要花钱，共用的系统指令只评一次。
    const memoKey = (text: string) => `${duty}\u0000${judgeRules.map(r => r.id).join(',')}\u0000${text}`
    const fresh = segs.filter(s => !sourceMemo.has(memoKey(s.text)))
    judgeItems = new Set(fresh.map(s => s.text)).size
    // 小模型在判定线附近不稳定：同一段两次评审可能一次 2 分一次 1 分。扫描评 SCAN_PASSES 遍，每条规则取高分；
    // 多出来的误报由后面的对照输出去掉。
    const items = fresh.map(s => ({ id: s.id, text: s.text }))
    const passes = await Promise.all(Array.from({ length: SCAN_PASSES }, (_, i) => judge(items, judgeRules, { ...judgeOpts(opts, 'source', duty), nonce: i === 0 ? opts.nonce : `${opts.nonce ?? ''}-pass${i + 1}` })))
    for (const seg of fresh) {
      let best: Record<string, { score: number; evidence: string }> | undefined
      for (const res of passes) {
        const scores = res.get(seg.id)
        if (!scores) continue
        best ??= {}
        for (const [ruleId, v] of Object.entries(scores)) if (!best[ruleId] || v.score > best[ruleId].score) best[ruleId] = v
      }
      if (best) sourceMemo.set(memoKey(seg.text), best)
    }
    for (const seg of segs) {
      for (const rule of judgeRules) {
        if (!judged(rule, seg)) continue
        const j = fromJudge(sourceMemo.get(memoKey(seg.text))?.[rule.id])
        if (j) source.set(key(rule.id, seg.id), merge(source.get(key(rule.id, seg.id)), j)!)
      }
    }
    // 评审命中的输入段逐个对照输出，确认输出的症状确实和这一段有关。
    // 文风类也要过这一步：输出有 AI 味时，小模型会把同批靠前的几段一起判中。
    await Promise.all(judgeRules.map(async rule => {
      const hits = stage.segments
        .filter(seg => (source.get(key(rule.id, seg.id))?.score ?? 0) >= HIT)
        .sort((a, b) => source.get(key(rule.id, b.id))!.score - source.get(key(rule.id, a.id))!.score)
        .slice(0, MAX_EFFECT_CHECKS)
      await Promise.all(hits.map(async seg => {
        const [e] = await effectScores(duty, rule, seg.text, [stage.output], opts)
        // 对照评审本身有随机性：同一对输入输出重评一次，约四成命中会变成不命中（实战复盘）。
        // 所以命中的再评一遍，两遍都命中才算数；第二遍没命中的降为「嫌疑」并注明。
        if (e.score >= HIT && CONFIRM_PASSES > 1) {
          const [again] = await effectScores(duty, rule, seg.text, [stage.output], { ...opts, nonce: `${opts.nonce ?? ''}-confirm` })
          if (again.score < HIT) {
            effect.set(key(rule.id, seg.id), { score: 1, evidence: [`（两次评审不一致，第一次 ${e.score} 分、第二次 ${again.score} 分，不算命中）${e.evidence[0] ?? ''}`], methods: e.methods })
            return
          }
        }
        effect.set(key(rule.id, seg.id), e)
      }))
    }))
  }

  const suspects: Suspect[] = []
  for (const rule of rules) {
    for (const seg of stage.segments) {
      const s = source.get(key(rule.id, seg.id))
      if (!s || s.score < HIT) continue
      const viaJudge = s.methods.includes('评审')
      const out = rule.relation || rule.detect.includes('overlap') || viaJudge ? effect.get(key(rule.id, seg.id)) : output[rule.id]
      // 照抄类只在确有重合时才算数：示例本身存在不是问题。
      if (rule.detect.includes('overlap') && !rule.detect.includes('judge') && !out) continue
      suspects.push({ ruleId: rule.id, ruleName: rule.name, severity: rule.severity, segmentId: seg.id, label: seg.label, source: seg.source, sourceScore: s, outputScore: out, status: (out?.score ?? 0) >= HIT ? (rule.suspect_only || stage.meta.argOnly ? 'unconfirmed' : 'infected') : 'suspect' })
    }
  }
  suspects.sort((a, b) =>
    RANK[a.status] - RANK[b.status]
    || (b.sourceScore.score + (b.outputScore?.score ?? 0)) - (a.sourceScore.score + (a.outputScore?.score ?? 0))
    || SEVERITY[a.severity] - SEVERITY[b.severity])
  return { output, suspects, judgeItems }
}
