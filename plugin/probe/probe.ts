/** E11/E12 探针：验证 dsh 能加载仓库外的插件、解析它自己目录下的依赖、注册命令并读到当前 Session。 */
import type { Context } from '@deepseek-ai/cordis'
import { parse } from 'yaml'

export const name = 'context-tracer-probe'
export const inject = ['commands']

export function apply(ctx: Context) {
  const viaOwnDependency = parse('ok: true') as { ok: boolean }
  console.log(`[context-tracer-probe] loaded; own dependency resolved: ${viaOwnDependency.ok}`)
  ctx.effect(() => ctx.commands.register({
    name: 'context-trace-probe',
    description: '探针：返回当前 Session 的事件数',
    handler: async (invocation) => {
      const sessionQuery = ctx.get('sessionQuery')
      if (sessionQuery === undefined) return { kind: 'error', text: 'sessionQuery 服务不可用' }
      const snapshot = await sessionQuery.readSession(invocation.agent.session.id)
      const types: Record<string, number> = {}
      for (const e of snapshot.events) types[e.type] = (types[e.type] ?? 0) + 1
      return { kind: 'success', text: `events=${snapshot.events.length} ${JSON.stringify(types)}` }
    },
  }), 'context-tracer-probe: command')

  // 自测：没有浏览器时，由插件自己建一个 Agent 并执行上面的命令，验证整条链路。
  console.log(`[context-tracer-probe] selftest env=${process.env.TRACER_SELFTEST}`)
  if (process.env.TRACER_SELFTEST === '1') {
    ctx.effect(() => {
      const timer = setTimeout(() => void selfTest(ctx).catch(e => console.log(`[context-tracer-probe] selftest failed: ${e?.stack ?? e}`)), 3000)
      return () => clearTimeout(timer)
    })
  }
}

async function selfTest(ctx: Context) {
  const agents = ctx.get('agents')
  if (agents === undefined) return console.log('[context-tracer-probe] selftest: agents 服务不可用')
  const signal = AbortSignal.timeout(25000)
  console.log('[context-tracer-probe] selftest: creating agent…')
  const handle = await agents.create({ sessionId: `tracer-probe-${Date.now()}` as never, meta: { cwd: process.cwd() }, signal } as never)
  try {
    const listed = ctx.commands.list(handle.agent).map(c => c.name)
    console.log(`[context-tracer-probe] selftest: command listed=${listed.includes('context-trace-probe')}`)
    const first = await ctx.commands.execute(handle.agent, '/context-trace-probe', [], signal)
    console.log(`[context-tracer-probe] selftest: first run → ${JSON.stringify(first?.result)}`)
    const second = await ctx.commands.execute(handle.agent, '/context-trace-probe', [], signal)
    console.log(`[context-tracer-probe] selftest: second run → ${JSON.stringify(second?.result)}`)
  } finally {
    await handle.dispose()
  }
}
