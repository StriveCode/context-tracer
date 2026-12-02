/**
 * 来源追踪：按轨迹事件的先后，记下每一行文字最早出现在哪个事件里、是作为入参还是出参。
 * 一行文字最早作为某步骤的出参出现，它就是那一步产出的；最早作为入参出现，它就是外部给定的材料。
 * 这是精确匹配（去空白后逐字相同），不靠相似度。
 */

export interface TraceEvent {
  sequence: number
  step: string
  event: string
  /** 该事件对应的环节或步骤的标识，由适配器给出。 */
  node: string
  input?: unknown
  output?: unknown
}

export interface Origin {
  node: string
  step: string
  sequence: number
  kind: 'in' | 'out'
}

const MIN_UNIT_CHARS = 20

function leaves(value: unknown, out: string[]): void {
  if (typeof value === 'string') out.push(value)
  else if (Array.isArray(value)) value.forEach(v => leaves(v, out))
  else if (typeof value === 'object' && value !== null) Object.values(value).forEach(v => leaves(v, out))
}

/** 把任意值拆成可比对的行：取所有字符串叶子，字符串本身若是 JSON 再展开，按行切，去空白，丢掉过短的。 */
export function unitsOf(value: unknown): string[] {
  const strings: string[] = []
  leaves(value, strings)
  const units: string[] = []
  for (const s of strings) {
    const t = s.trim()
    if ((t.startsWith('{') || t.startsWith('[')) && t.length > 2) {
      try {
        units.push(...unitsOf(JSON.parse(t)))
        continue
      } catch {
        // 不是 JSON，按普通文本处理。
      }
    }
    for (const line of s.split('\n')) {
      const u = line.replace(/\s+/g, '')
      if (u.length >= MIN_UNIT_CHARS) units.push(u)
    }
  }
  return units
}

/** @returns 每一行文字的最早出处。 */
export function firstSeen(events: TraceEvent[]): Map<string, Origin> {
  const seen = new Map<string, Origin>()
  for (const e of [...events].sort((a, b) => a.sequence - b.sequence)) {
    for (const [kind, value] of [['in', e.input], ['out', e.output]] as const) {
      if (value === undefined) continue
      for (const u of unitsOf(value)) {
        if (!seen.has(u)) seen.set(u, { node: e.node, step: e.step, sequence: e.sequence, kind })
      }
    }
  }
  return seen
}
