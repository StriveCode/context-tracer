/**
 * DeepSeek Harness 插件：注册 /context-trace 命令，诊断当前会话的上下文。
 * 读当前会话的事件，交给分析核心（lib/core，由仓库的 core/ 编译而来），把结论返回给用户，完整报告写到临时目录。
 *
 * 模型评审是可选的：启动 dsh 的进程里配了 TRACER_BASE_URL 和 TRACER_API_KEY 时才调模型，否则只做本地检测。
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { collectDsh } from './lib/core/src/collect/dsh.js'
import { countGroups, diagnose } from './lib/core/src/diagnose.js'
import { stats } from './lib/core/src/llm.js'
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
    description: '诊断当前会话：哪一步的哪段输入把结果带偏了，以及上下文里重复的大段',
    handler: async (invocation) => {
      try {
        return { kind: 'success', text: await trace(ctx, invocation.agent.session.id) }
      } catch (e) {
        return { kind: 'error', text: `上下文诊断失败：${String(e instanceof Error ? e.message : e).slice(0, 500)}` }
      }
    },
  }), 'context-tracer: command')
}

/**
 * @param sessionId 要诊断的会话。
 * @returns 给用户看的摘要文字。
 */
export async function trace(ctx, sessionId) {
  const sessionQuery = ctx.get('sessionQuery')
  if (sessionQuery === undefined) throw new Error('读不到会话：sessionQuery 服务不可用')
  const snapshot = await sessionQuery.readSession(sessionId)
  const { run, unsupportedOps } = collectDsh(snapshot.events, sessionId)
  if (run.stages.length === 0) return '当前会话里还没有模型回复，没有可诊断的内容。'

  // 评审接口的密钥可以放在环境变量里，也可以放在本机配置文件里（~/.context-tracer/*.env）。
  loadEnvFiles()
  const useJudge = Boolean(process.env.TRACER_BASE_URL && process.env.TRACER_API_KEY)
  const before = { ...stats }
  const { results, failed } = await diagnose(run, loadRules(), { useJudge, cacheDir: process.env.TRACER_CACHE_DIR || undefined })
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

  const head = [
    `诊断了 ${run.stages.length} 步模型调用：已传染 ${countGroups(results, 'infected')} 处，待核实 ${countGroups(results, 'unconfirmed')} 处，嫌疑 ${countGroups(results, 'suspect')} 处。`,
    useJudge ? '' : '这次只做了本地检测（重复的大段、占位符、客套话残留）。要查夹带指令、工具失败被忽略这类问题，需要配置 TRACER_BASE_URL 和 TRACER_API_KEY：设在启动 dsh 的环境里，或写进 ~/.context-tracer/ 下以 .env 结尾的文件。',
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
