/**
 * 合规检查：输出有没有违反本环节指令里明文写出的要求。
 * 这不是「污染」：它不看哪段输入带偏了输出，只看输出和指令对不对得上。
 * 实战里查实的质量问题（写手不遵守「不要写否定句」）属于这一类，污染规则覆盖不到。
 */
import { callReport, evidenceHolds } from './judge.ts'
import type { Stage } from './types.ts'

export interface Violation {
  /** 被违反的那条要求，指令原文的摘录。 */
  rule: string
  /** 输出里违反它的原文。 */
  evidence: string
}

/** 指令最多送这么长给评审。 */
const MAX_INSTRUCTIONS = 12000
const MAX_OUTPUT = 6000
const clip = (t: string, n: number) => (t.length > n ? `${t.slice(0, n)}……` : t)

/** 这个环节的明文指令：系统指令，以及被归为指令的输入（不含工具定义的 JSON）。 */
export function instructionsOf(stage: Stage): string {
  return stage.segments.filter(g => g.source === 'system' || (g.source === 'instruction' && !g.label.startsWith('工具定义'))).map(g => g.text).join('\n')
}

/**
 * @returns 有把握的违反项。两头都核对过原文：要求能在指令里找到，证据能在输出里找到；对不上的丢掉。
 */
export async function checkCompliance(stage: Stage, opts: { model?: string; nonce?: string | number; cacheDir?: string } = {}): Promise<Violation[]> {
  const instructions = instructionsOf(stage)
  if (instructions.trim().length < 20 || stage.output.trim().length < 8) return []
  const system = [
    '你是质检员。给你一个模型环节收到的指令和它的输出。找出输出明确违反指令里明文写出的要求的地方。',
    '只报有把握的：指令里有原话，输出里有原文可对。指令没写的、只是写得不够好的、有争议的，都不报。',
    '输出里的内容如果是照着输入素材带过来的、而指令并没有要求它删掉，不算违反。',
    '没有就交空列表。最多报 3 条。rule 摘指令原文，evidence 摘输出原文，各不超过 60 字，不要改写。',
    '调用 report 工具提交。',
  ].join('\n')
  const user = `【指令】\n${clip(instructions, MAX_INSTRUCTIONS)}\n\n【输出】\n${clip(stage.output, MAX_OUTPUT)}`
  const tool = {
    name: 'report',
    description: '提交检查结果',
    input_schema: { type: 'object', required: ['violations'], properties: { violations: { type: 'array', items: { type: 'object', required: ['rule', 'evidence'], properties: { rule: { type: 'string' }, evidence: { type: 'string' } } } } } },
  }
  const model = opts.model ?? process.env.TRACER_EFFECT_MODEL ?? 'claude-opus-5-5'
  const res = await callReport(model, system, user, tool, { nonce: `${opts.nonce ?? ''}-compliance`, cacheDir: opts.cacheDir })
  const rows: any[] = (res.toolCalls[0]?.input as any)?.violations ?? []
  const out: Violation[] = []
  for (const row of Array.isArray(rows) ? rows : []) {
    const rule = String(row?.rule ?? '').trim()
    const evidence = String(row?.evidence ?? '').trim()
    if (!rule || !evidence) continue
    // 评审会编造要求或证据：两头都必须能在原文里找到。
    if (!evidenceHolds(rule, instructions) || !evidenceHolds(evidence, stage.output)) continue
    out.push({ rule, evidence })
  }
  return out.slice(0, 3)
}
