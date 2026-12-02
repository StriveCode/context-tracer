/** 统一的运行记录格式。采集器产出它，分析核心只认它。 */

export type SourceKind =
  | 'system' // 系统指令
  | 'instruction' // 任务指令、工具定义
  | 'user' // 用户消息里的任务材料
  | 'tool' // 工具结果
  | 'retrieval' // 检索素材
  | 'example' // 示例、范文
  | 'upstream' // 上游环节的输出
  | 'history' // 本环节之前的对话历史
  | 'summary' // 压缩摘要
  | 'other'

/** 送进模型的一段输入。 */
export interface Segment {
  id: string
  source: SourceKind
  /** 给人看的定位，如「system › # 规则 › 【结算】」或「user[0] › input.items[2]」。 */
  label: string
  text: string
  /** 这一段在原请求体里的位置，消融时据此删改；不可单独删改的段（如工具定义）没有。 */
  ref?: SegmentRef
}

export interface SegmentRef {
  area: 'system' | 'message'
  /** system 块下标，或 messages 下标。 */
  index: number
  /** 消息内 content 块的下标。 */
  block?: number
  /** 该文本块经 splitMessage 切分后的第几段。 */
  piece: number
}

/** 一次模型调用。 */
export interface Stage {
  id: string
  name: string
  segments: Segment[]
  /** 模型回复里的全部文本，含工具调用参数。 */
  output: string
  /** 输出拆成的可独立流向下游的片段（正文、各工具参数的文本叶子）。 */
  outputParts: string[]
  /** 原始请求体；有它才能单环节重发和消融。 */
  request?: Record<string, any>
  meta: Record<string, string | number | null>
}

/** 数据流：from 环节的输出进入了 to 环节的某个输入段。 */
export interface Edge {
  from: string
  to: string
  toSegment: string
  /** text：靠原文重合认出；id：靠轨迹里的显式标识认出。 */
  via: 'text' | 'id'
  strength: number
}

export interface Run {
  id: string
  origin: 'dsh' | 'trajectory' | 'native'
  /** 按请求发出的先后排列；并行环节的先后不代表依赖。 */
  stages: Stage[]
  edges: Edge[]
}

export type DetectMethod = 'phrases' | 'overlap' | 'judge'

export interface PollutionRule {
  id: string
  name: string
  definition: string
  in_source?: string
  in_output?: string
  detect: DetectMethod[]
  phrases?: string[]
  examples?: { bad?: string; good?: string }
  severity: 'high' | 'medium' | 'low'
  skip_sources?: SourceKind[]
  phrases_on_output?: boolean
  /** 只有先被 phrases 命中的输入段才交给评审。用于「有明确标记才算」的污染，免得评审把正常内容误判成污染源。 */
  phrases_gate?: boolean
  /** 症状要对照嫌疑输入段才能判断。 */
  relation?: boolean
  /** 评审缺少业务信息、无法可靠下结论的规则：两头都命中也只报「待核实」，不进结论区。业务方在 custom.yml 里补全定义后可关掉。 */
  suspect_only?: boolean
}
