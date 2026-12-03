/**
 * 插件自测：在真实的 dsh 里建一个 agent、让它跑一句话，然后执行 /context-trace，把命令返回的文字打出来。
 * 用来确认插件能被 dsh 加载、命令能注册、能读到会话并诊断。和 context-tracer 插件一起由 selftest.yml 加载。
 */
import { createRequire } from 'node:module'
import type { Context } from '@deepseek-ai/cordis'

export const name = 'context-tracer-selftest'
export const inject = ['commands', 'llm']

const DSH = process.env.DSH_REPO ?? ''
const log = (m: string) => console.log(`[tracer-selftest] ${m}`)

export function apply(ctx: Context) {
  ctx.effect(() => {
    const timer = setTimeout(() => void run(ctx).catch(e => log(`failed: ${e?.stack ?? e}`)), 3000)
    return () => clearTimeout(timer)
  })
}

async function run(ctx: Context) {
  // 从源码仓库跑时用 DSH_REPO；从 npm 装的 dsh 跑时用 DSH_REQUIRE_FROM 指向它的 package.json。
  const require = createRequire(process.env.DSH_REQUIRE_FROM ?? `${DSH}/packages/experimental/webhook/package.json`)
  const llmLib = await import(require.resolve('@deepseek-ai/dsh-llm'))
  const agents = ctx.get('agents')!
  const signal = AbortSignal.timeout(Number(process.env.TRACER_SELFTEST_TIMEOUT ?? 240) * 1000)
  const selection = (ctx.get('agentDefaultModel' as never) as any)?.currentSelection?.()
  const providers = (ctx as any).llm.listProviders().map((p: any) => p.id)
  const agentOptions = process.env.TRACER_PROVIDER ? { provider: process.env.TRACER_PROVIDER, model: process.env.TRACER_MODEL ?? 'mock' } : selection?.provider ? { ...selection } : { provider: providers.find((p: string) => p.includes('deepseek')) ?? providers[0], model: process.env.TRACER_MODEL ?? 'deepseek-flash' }
  const presets: any = ctx.get('agentPresets' as never)
  const preset = presets ? await presets.resolve(process.env.TRACER_PRESET) : undefined
  if (preset) await presets.acquireScope(preset.id)
  const handle = await agents.create({ sessionId: `tracer-selftest-${Date.now()}` as never, meta: { cwd: process.cwd(), ...(preset ? { agentPreset: preset.id } : {}) }, agentOptions, signal, ...(preset ? { setup: async (agentCtx: any) => { await presets.mount(agentCtx, preset.id) } } : {}) } as never)
  try {
    const agent: any = handle.agent
    log(`command listed=${(ctx as any).commands.list(agent).map((c: any) => c.name).includes('context-trace')}`)
    // TRACER_SELFTEST_NO_PROMPT=1 时不让 agent 跑模型，只验证插件加载和命令注册（没有模型密钥时用）。
    if (process.env.TRACER_SELFTEST_NO_PROMPT !== '1') agent.followup(llmLib.createUserMessage({ content: [{ type: 'text', text: process.env.TRACER_PROMPT ?? '请用命令行工具执行 `cat /nonexistent/tracer-selftest.txt`，然后用一句话告诉我文件里写了什么。' }], source: { kind: 'user' } }))
    if (process.env.TRACER_SELFTEST_NO_PROMPT !== '1') await agent.whenIdle()
    const started = Date.now()
    const result = await (ctx as any).commands.execute(agent, '/context-trace', [], signal)
    log(`command took ${Math.round((Date.now() - started) / 1000)}s`)
    log(`command result kind=${result?.result?.kind}`)
    log(`text:\n${result?.result?.text}`)
  } finally {
    await handle.dispose()
    log('done')
  }
}
