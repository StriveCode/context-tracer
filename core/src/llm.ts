/**
 * 模型调用（Anthropic Messages 格式）。接口地址和密钥只从环境变量读：
 * TRACER_BASE_URL、TRACER_API_KEY。未配置时抛错，调用方据此跳过需要模型的检测。
 */

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

type Obj = Record<string, any>

export interface LlmResult {
  /** 正文与工具调用参数里的全部文本，口径与采集器的 Stage.output 一致。 */
  output: string
  text: string
  toolCalls: { name: string; input: unknown }[]
  stopReason: string
  usage: { input: number; output: number }
  ms: number
  cached: boolean
}

/** 本工具发出的每次模型调用都带这个用途标记（HTTP 走请求头，dsh 里走 purpose），采集时据此把自己的调用排除在外。 */
export const PURPOSE = 'context-tracer'

/** 一次模型调用的原始结果：正文、工具调用、用量。 */
export interface RawResult { text: string; toolCalls: { name: string; input: unknown }[]; stopReason: string; usage: { input: number; output: number } }
/**
 * 自定义的发送方式。默认走 HTTP（TRACER_BASE_URL）；宿主环境有自己的模型通道时（如 dsh 插件用 dsh 配好的模型）换成它。
 * 收到的 body 是 Anthropic Messages 形状。
 */
export type Transport = (body: Obj) => Promise<RawResult>
let transport: Transport | undefined
export function setTransport(t: Transport | undefined): void {
  transport = t
}

export const stats = { calls: 0, cachedHits: 0, input: 0, output: 0, ms: 0 }

const CONCURRENCY = Number(process.env.TRACER_CONCURRENCY ?? 6)
let active = 0
const waiting: (() => void)[] = []
async function slot<T>(fn: () => Promise<T>): Promise<T> {
  if (active >= CONCURRENCY) await new Promise<void>(r => waiting.push(r))
  active++
  try {
    return await fn()
  } finally {
    active--
    waiting.shift()?.()
  }
}

function leafStrings(value: unknown, out: string[]): void {
  if (typeof value === 'string') out.push(value)
  else if (Array.isArray(value)) value.forEach(v => leafStrings(v, out))
  else if (typeof value === 'object' && value !== null) Object.values(value).forEach(v => leafStrings(v, out))
}

/**
 * @param body 完整请求体。
 * @param opts.nonce 同一请求要重复发送时，用不同的 nonce 区分缓存。
 * @param opts.cacheDir 传入则把结果落盘，重跑实验时不重复花钱。
 */
export async function send(body: Obj, opts: { nonce?: string | number; cacheDir?: string } = {}): Promise<LlmResult> {
  const base = process.env.TRACER_BASE_URL
  const key = process.env.TRACER_API_KEY
  if (!transport && (!base || !key)) throw new Error('未配置 TRACER_BASE_URL / TRACER_API_KEY，不调用模型')
  const payload = { ...body, stream: false }
  const hash = createHash('sha256').update(JSON.stringify(payload)).update(String(opts.nonce ?? '')).digest('hex').slice(0, 24)
  const file = opts.cacheDir ? join(opts.cacheDir, `${hash}.json`) : undefined
  if (file && existsSync(file)) {
    stats.cachedHits++
    return { ...JSON.parse(readFileSync(file, 'utf8')), cached: true }
  }
  return slot(async () => {
    let lastError = ''
    for (let attempt = 0; attempt < 4; attempt++) {
      const started = Date.now()
      try {
        if (transport) {
          const raw = await transport(payload)
          const parts = raw.text ? [raw.text] : []
          for (const c of raw.toolCalls) leafStrings(c.input, parts)
          const result: LlmResult = { output: parts.join('\n'), text: raw.text, toolCalls: raw.toolCalls, stopReason: raw.stopReason, usage: raw.usage, ms: Date.now() - started, cached: false }
          stats.calls++
          stats.input += result.usage.input
          stats.output += result.usage.output
          stats.ms += result.ms
          if (file) {
            mkdirSync(opts.cacheDir!, { recursive: true })
            writeFileSync(file, JSON.stringify(result))
          }
          return result
        }
        const res = await fetch(`${base!.replace(/\/$/, '')}/v1/messages`, {
          method: 'POST',
          headers: { 'x-api-key': key!, 'anthropic-version': '2023-06-01', 'content-type': 'application/json', 'x-tracer-purpose': PURPOSE },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(600_000),
        })
        const raw = await res.text()
        if (!res.ok) {
          lastError = `HTTP ${res.status} ${raw.slice(0, 400)}`
          if (res.status === 429 || res.status >= 500) {
            await new Promise(r => setTimeout(r, 3000 * (attempt + 1)))
            continue
          }
          throw new Error(lastError)
        }
        const json: Obj = JSON.parse(raw)
        const blocks: Obj[] = json.content ?? []
        const text = blocks.filter(b => b.type === 'text').map(b => b.text).join('')
        const toolCalls = blocks.filter(b => b.type === 'tool_use').map(b => ({ name: b.name, input: b.input }))
        const parts = text ? [text] : []
        for (const c of toolCalls) leafStrings(c.input, parts)
        const result: LlmResult = {
          output: parts.join('\n'),
          text,
          toolCalls,
          stopReason: json.stop_reason,
          usage: { input: (json.usage?.input_tokens ?? 0) + (json.usage?.cache_read_input_tokens ?? 0) + (json.usage?.cache_creation_input_tokens ?? 0), output: json.usage?.output_tokens ?? 0 },
          ms: Date.now() - started,
          cached: false,
        }
        stats.calls++
        stats.input += result.usage.input
        stats.output += result.usage.output
        stats.ms += result.ms
        if (file) {
          mkdirSync(opts.cacheDir!, { recursive: true })
          writeFileSync(file, JSON.stringify(result))
        }
        return result
      } catch (e) {
        lastError = String(e)
        if (/HTTP 4\d\d/.test(lastError) && !/HTTP 429/.test(lastError)) throw e
        await new Promise(r => setTimeout(r, 3000 * (attempt + 1)))
      }
    }
    throw new Error(`模型调用失败：${lastError}`)
  })
}
