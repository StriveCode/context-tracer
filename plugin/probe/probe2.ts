/**
 * E13/E15 探针。
 * E13：拦截 dsh 真实发出的模型请求，与「按 Session 日志前缀重放」重建出的消息序列逐条比对。
 * E15：插件内用 ctx.llm.stream 发一次独立调用，确认不往 Session 日志里写事件。
 */
import { createRequire } from 'node:module'
import type { Context } from '@deepseek-ai/cordis'

export const name = 'context-tracer-probe2'
export const inject = ['commands', 'llm']

const DSH = process.env.DSH_REPO ?? ''
const log = (m: string) => console.log(`[tracer-probe2] ${m}`)

export function apply(ctx: Context) {
  const captured: any[] = []
  ctx.on('llm/stream' as never, function (this: unknown, options: any, next: () => unknown) {
    captured.push({ purpose: options.purpose, sessionId: options.sessionId, system: options.system, messages: JSON.parse(JSON.stringify(options.messages)), tools: (options.tools ?? []).map((t: any) => t.name), provider: options.provider, model: options.model })
    return next()
  } as never)
  ctx.effect(() => {
    const timer = setTimeout(() => void run(ctx, captured).catch(e => log(`failed: ${e?.stack ?? e}`)), 3000)
    return () => clearTimeout(timer)
  })
}

const norm = (m: any) => JSON.stringify({ role: m.role, content: m.content })

async function run(ctx: Context, captured: any[]) {
  const require = createRequire(`${DSH}/packages/experimental/webhook/package.json`)
  const sessionLib = await import(require.resolve('@deepseek-ai/dsh-session'))
  const llmLib = await import(require.resolve('@deepseek-ai/dsh-llm'))
  const agents = ctx.get('agents')!
  const signal = AbortSignal.timeout(240_000)
  const providers = (ctx as any).llm.listProviders().map((p: any) => p.id)
  const selection = (ctx.get('agentDefaultModel' as never) as any)?.currentSelection?.()
  log(`providers=${JSON.stringify(providers)} defaultSelection=${JSON.stringify(selection)}`)
  const agentOptions = selection?.provider ? { ...selection } : { provider: providers.find((p: string) => p.includes('deepseek')) ?? providers[0], model: process.env.TRACER_MODEL ?? 'deepseek-v4-pro' }
  const presets: any = ctx.get('agentPresets' as never)
  log(`agentPresets methods=${presets ? JSON.stringify(Object.getOwnPropertyNames(Object.getPrototypeOf(presets))) : 'none'}`)
  let preset: any
  try { preset = presets ? await presets.resolve(process.env.TRACER_PRESET) : undefined } catch (e) { log(`preset resolve failed: ${String(e).slice(0, 200)}`) }
  log(`preset=${preset?.id}`)
  const scope = preset ? await presets.acquireScope(preset.id) : undefined
  const handle = await agents.create({ sessionId: `tracer-probe2-${Date.now()}` as never, meta: { cwd: process.cwd(), ...(preset ? { agentPreset: preset.id } : {}) }, agentOptions, signal, ...(preset ? { setup: async (agentCtx: any) => { await presets.mount(agentCtx, preset.id) } } : {}) } as never)
  void scope
  try {
    const agent: any = handle.agent
    agent.followup(llmLib.createUserMessage({ content: [{ type: 'text', text: process.env.TRACER_PROMPT ?? '请用你的命令行工具执行 `echo tracer-e13`，然后只用一句话告诉我输出是什么。' }], source: { kind: 'user' } }))
    await agent.whenIdle()
    const events: any[] = (await ctx.get('sessionQuery')!.readSession(agent.session.id)).events
    const types: Record<string, number> = {}
    for (const e of events) types[e.type] = (types[e.type] ?? 0) + 1
    log(`session events=${events.length} ${JSON.stringify(types)}`)
    for (const e of events.filter(e => e.type === 'turn/end' || e.type === 'error' || e.type.includes('fail'))) log(`${e.type} ${JSON.stringify(e.data).slice(0, 600)}`)
    log(`all captured=${captured.length} ${JSON.stringify(captured.map(c => [c.purpose, c.sessionId, c.model]))}`)
    const snap: any = await ctx.get('sessionQuery')!.readSession(agent.session.id)
    log(`snapshot keys=${JSON.stringify(Object.keys(snap))} subagentCatalog=${JSON.stringify(snap.subagentCatalog ?? null).slice(0, 600)}`)
    for (const e of events.filter(e => /subagent|agent\/spawn|delegat/i.test(e.type))) log(`  ${e.seq} ${e.type} ${JSON.stringify(e.data).slice(0, 300)}`)
    for (const e of events.filter(e => e.type === 'tool/call')) log(`  tool/call ${JSON.stringify(e.data).slice(0, 300)}`)
    const otherSessions = [...new Set(captured.map(c => c.sessionId))].filter(id => id !== agent.session.id)
    log(`其他 Session 的请求: ${JSON.stringify(otherSessions)}`)
    for (const id of otherSessions) {
      try {
        const child: any = await ctx.get('sessionQuery')!.readSession(id)
        const t: Record<string, number> = {}
        for (const e of child.events) t[e.type] = (t[e.type] ?? 0) + 1
        log(`  子 Session ${id}: events=${child.events.length} header=${JSON.stringify(child.header ?? child.meta ?? null).slice(0, 300)} types=${JSON.stringify(t)}`)
      } catch (e) { log(`  读子 Session 失败 ${id}: ${String(e).slice(0, 200)}`) }
    }
    const mine = captured.filter(c => c.sessionId === agent.session.id)
    log(`captured requests=${mine.length} purposes=${JSON.stringify(mine.map(c => c.purpose ?? 'loop'))} model=${mine[0]?.provider}/${mine[0]?.model}`)
    const loop = mine.filter(c => c.purpose === undefined || c.purpose === 'agent-loop' || c.purpose === 'turn')
    const steps = events.filter(e => e.type === 'step/start')
    log(`step/start=${steps.length} loop requests=${loop.length}`)
    steps.forEach((step, i) => {
      const real = loop[i]
      if (!real) return log(`step ${i}: 没有对应的真实请求`)
      // 请求发出时可见的日志前缀：到这一步第一条 assistant/message 之前为止。
      const firstReply = events.find(e => e.seq > step.seq && (e.type === 'assistant/message' || e.type === 'step/end'))
      const prefix = events.slice(0, firstReply ? firstReply.seq : events.length)
      const fold = sessionLib.foldSurface(prefix)
      const rebuilt = fold.nodes.map((seq: number) => sessionLib.deriveEventMessage(events[seq], fold.projectedMessages)).filter(Boolean)
      const header = sessionLib.foldRequestHeader(prefix)
      const realMsgs = real.messages.map(norm)
      const rebuiltAll = rebuilt.map(norm)
      const rebuiltNoSystem = rebuilt.filter((m: any) => m.role !== 'system').map(norm)
      const sameAll = JSON.stringify(realMsgs) === JSON.stringify(rebuiltAll)
      const sameNoSys = JSON.stringify(realMsgs) === JSON.stringify(rebuiltNoSystem)
      const sysText = rebuilt.filter((m: any) => m.role === 'system').flatMap((m: any) => m.content.map((b: any) => b.text ?? '')).join('')
      const toolsSame = JSON.stringify((header?.tools ?? []).map((t: any) => t.name)) === JSON.stringify(real.tools)
      log(`step ${i}: 真实消息 ${realMsgs.length} 条 roles=${real.messages.map((m: any) => m.role).join(',')}；重建 ${rebuiltAll.length} 条 roles=${rebuilt.map((m: any) => m.role).join(',')}；逐条一致(含system)=${sameAll} 一致(不含system)=${sameNoSys}；system 一致=${real.system === undefined ? '真实请求无 system 字段' : real.system === sysText}；工具表一致=${toolsSame}(${real.tools.length} 个)；模型一致=${header?.config?.model === real.model}`)
      if (!sameAll && !sameNoSys) {
        const a = realMsgs, b = rebuiltAll.length === realMsgs.length ? rebuiltAll : rebuiltNoSystem
        const at = a.findIndex((x: string, k: number) => x !== b[k])
        log(`  首个不一致位置 ${at}\n   真实: ${String(a[at]).slice(0, 300)}\n   重建: ${String(b[at]).slice(0, 300)}`)
      }
    })

    // E15
    await new Promise(r => setTimeout(r, 8000))
    const beforeEvents = (await ctx.get('sessionQuery')!.readSession(agent.session.id)).events
    const before = beforeEvents.length
    const header = agent.session.requestHeader()
    let text = ''
    let finish = ''
    for await (const chunk of (ctx as any).llm.stream({ provider: header.config.provider, model: header.config.model, system: '你是评审。只回复一个词。', messages: [llmLib.createUserMessage({ content: [{ type: 'text', text: '请回复：收到' }], source: { kind: 'user' } })], sessionId: agent.session.id, purpose: 'context-tracer', signal })) {
      if (chunk.type === 'text-delta') text += chunk.text
      if (chunk.type === 'finish') finish = chunk.reason.kind
    }
    await new Promise(r => setTimeout(r, 8000))
    const afterEvents = (await ctx.get('sessionQuery')!.readSession(agent.session.id)).events
    const after = afterEvents.length
    log(`E15 新增事件类型: ${JSON.stringify(afterEvents.slice(before).map((e: any) => e.type))}`)
    log(`E15: 独立调用返回「${text.trim()}」finish=${finish}；Session 事件数 调用前 ${before} 调用后 ${after}`)
  } finally {
    await handle.dispose()
    log('done')
  }
}
