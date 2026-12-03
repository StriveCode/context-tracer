/**
 * DeepSeek Harness 插件：注册 /context-trace 命令，诊断当前会话的上下文。
 * 读当前会话的事件，交给分析核心（lib/core，由仓库的 core/ 编译而来），把结论返回给用户，完整报告写到临时目录。
 *
 * 模型评审是可选的：启动 dsh 的进程里配了 TRACER_BASE_URL 和 TRACER_API_KEY 时才调模型，否则只做本地检测。
 */
import { randomUUID } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { collectDsh } from './lib/core/src/collect/dsh.js'
import { countGroups, diagnose } from './lib/core/src/diagnose.js'
import { setTransport, stats } from './lib/core/src/llm.js'
import { loadEnvFiles } from './lib/core/src/env.js'
import { renderDetails, renderReport } from './lib/core/src/report.js'
import { loadRules } from './lib/core/src/rules.js'

export const name = 'context-tracer'
export const inject = ['commands']

/** 返回给用户的文字最多这么长，完整内容在报告文件里。 */
const MAX_REPLY_CHARS = 6000

export function apply(ctx) {
  ctx.effect(() => ctx.commands.register({
    name: 'context-trace',
    description: '诊断当前会话：上下文花在哪、哪里重复、哪段输入可能把结果带偏了。加 local 只做本地检测，不调模型',
    input: { hint: '[local]' },
    handler: async (invocation) => {
      try {
        return { kind: 'success', text: await trace(ctx, invocation.agent.session.id, { agent: invocation.agent, local: /\b(local|本地)\b/.test(String(invocation.rawInput ?? '')) }) }
      } catch (e) {
        return { kind: 'error', text: `上下文诊断失败：${String(e instanceof Error ? e.message : e).slice(0, 500)}` }
      }
    },
  }), 'context-tracer: command')
}

/**
 * 把一次评审调用转给 dsh 自己配置的模型。
 * 评审原本靠「强制调用工具」拿结构化结果；这里不依赖模型的工具调用能力，改成让它只输出一个 JSON，再解析回同样的形状。
 */
function dshTransport(ctx, agent, sessionId) {
  // llm 服务不是必需依赖：没有它时退回本地检测，所以用 ctx.get 取而不是在 inject 里声明。
  const llm = ctx.get('llm')
  if (!llm) return undefined
  const config = agent.session.requestHeader?.()?.config ?? {}
  if (!config.provider || !config.model) return undefined
  return async (body) => {
    const tool = body.tools?.[0]
    const system = [typeof body.system === 'string' ? body.system : '', tool ? `不要调用任何工具。只输出一个 JSON 对象，不要输出别的文字，也不要用代码块包起来。JSON 必须符合这个 JSON Schema：${JSON.stringify(tool.input_schema)}` : ''].filter(Boolean).join('\n')
    const text = body.messages.map(m => (typeof m.content === 'string' ? m.content : (m.content ?? []).map(b => b.text ?? '').join(''))).join('\n')
    let out = ''
    let usage = { input: 0, output: 0 }
    const run = async (extra) => {
      out = ''
      const signal = AbortSignal.timeout(300_000)
      for await (const chunk of llm.stream({ provider: config.provider, model: config.model, system, messages: [{ role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' }, id: randomUUID() }], sessionId, purpose: 'context-tracer', signal, ...extra })) {
        if (chunk.type === 'text-delta') out += chunk.text
        if (chunk.type === 'finish' && chunk.usage) usage = { input: (chunk.usage.input ?? 0) + (chunk.usage.cacheRead ?? 0), output: chunk.usage.output ?? 0 }
      }
    }
    // 评审是打分，不需要长时间思考：会话里配的思考强度常常是 high，照搬过来每次评审要十几秒。
    // 先按低强度发；模型不认这个档位时按它的默认设置重发一次。
    try {
      await run({ reasoningEffort: 'low' })
    } catch (e) {
      if (e?.name === 'TimeoutError' || e?.name === 'AbortError') throw e
      await run({})
    }
    if (!tool) return { text: out, toolCalls: [], stopReason: 'stop', usage }
    // 取出回复里的第一个完整 JSON 对象。
    const start = out.indexOf('{')
    const end = out.lastIndexOf('}')
    let input
    try {
      input = JSON.parse(out.slice(start, end + 1))
    } catch {
      return { text: out, toolCalls: [], stopReason: 'stop', usage }
    }
    return { text: '', toolCalls: [{ name: tool.name, input }], stopReason: 'tool_use', usage }
  }
}

/**
 * @param sessionId 要诊断的会话。
 * @param opts.agent 发起命令的 agent，用来拿 dsh 当前配置的模型。
 * @param opts.local 只做本地检测。
 * @returns 给用户看的摘要文字。
 */
export async function trace(ctx, sessionId, opts = {}) {
  const sessionQuery = ctx.get('sessionQuery')
  if (sessionQuery === undefined) throw new Error('读不到会话：sessionQuery 服务不可用')
  const snapshot = await sessionQuery.readSession(sessionId)
  const { run, unsupportedOps } = collectDsh(snapshot.events, sessionId)
  if (run.stages.length === 0) return '当前会话里还没有模型回复，没有可诊断的内容。'

  // 评审用哪个模型：配了专门的评审接口就用它；否则用 dsh 自己配置的模型；TRACER_PLUGIN_JUDGE 可以强制指定（http / dsh / off）。
  loadEnvFiles()
  const http = Boolean(process.env.TRACER_BASE_URL && process.env.TRACER_API_KEY)
  const want = process.env.TRACER_PLUGIN_JUDGE
  const viaDsh = !opts.local && want !== 'off' && want !== 'http' && (want === 'dsh' || !http) && opts.agent ? dshTransport(ctx, opts.agent, sessionId) : undefined
  const useJudge = !opts.local && want !== 'off' && (Boolean(viaDsh) || (http && want !== 'dsh'))
  const judgeBy = !useJudge ? '' : viaDsh ? `dsh 当前的模型（${opts.agent.session.requestHeader().config.model}）` : '环境里配置的评审接口'
  setTransport(viaDsh)
  const before = { ...stats }
  let diagnosis
  try {
    diagnosis = await diagnose(run, loadRules(), { useJudge, cacheDir: process.env.TRACER_CACHE_DIR || undefined })
  } finally {
    setTransport(undefined)
  }
  const { results, failed } = diagnosis
  const report = renderReport(run, results, {
    judged: useJudge,
    calls: stats.calls - before.calls,
    cachedHits: stats.cachedHits - before.cachedHits,
    inputTokens: stats.input - before.input,
    outputTokens: stats.output - before.output,
    failed,
    unsupportedOps,
    noRequest: true,
  })
  const dir = join(tmpdir(), 'context-tracer', String(sessionId).replace(/[^\w.-]/g, '_'))
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'report.md')
  writeFileSync(file, report)
  // 报告里会指向同目录的 details.md（逐次调用的流水和完整证据）。
  writeFileSync(join(dir, 'details.md'), renderDetails(run, results))

  const violated = results.filter(r => r.violations?.length).length
  const head = [
    `诊断了 ${run.stages.length} 步模型调用：线索 ${countGroups(results, 'infected')} 条，待核实 ${countGroups(results, 'unconfirmed')} 处，嫌疑 ${countGroups(results, 'suspect')} 处${useJudge ? `，${violated} 步的输出没遵守指令的明文要求` : ''}。`,
    useJudge ? `评审用的是 ${judgeBy}，共 ${stats.calls - before.calls} 次调用。` : '这次只做了本地检测（上下文构成、重复的大段、占位符、客套话残留），没有调模型。',
    `完整报告：${file}`,
  ].filter(Boolean).join('\n')
  // 摘要后面附上报告开头的两节，够用户判断要不要打开完整报告。
  const section = (title) => {
    const at = report.indexOf(`## ${title}`)
    if (at < 0) return ''
    const end = report.indexOf('\n## ', at + 1)
    return report.slice(at, end < 0 ? undefined : end).trim()
  }
  const body = [section('先看这里'), section('发现的问题')].filter(Boolean).join('\n\n')
  return `${head}\n\n${body}`.slice(0, MAX_REPLY_CHARS)
}
