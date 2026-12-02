/**
 * 自测用的假模型：注册 provider「mock」、模型「mock」，每次调用都返回同一句固定回复，不发任何网络请求。
 * 没有模型密钥时，用它让 agent 跑出一个带模型回复的会话，好验证 /context-trace 的完整流程。
 * 回复内容用环境变量 TRACER_MOCK_REPLY 指定。
 */
import { createRequire } from 'node:module'

export const name = 'context-tracer-mock-llm'
export const inject = ['llm']

export async function apply(ctx) {
  const require = createRequire(process.env.DSH_REQUIRE_FROM ?? `${process.env.DSH_REPO ?? ''}/packages/experimental/webhook/package.json`)
  const { LlmAdapter } = await import(require.resolve('@deepseek-ai/dsh-llm'))
  const reply = process.env.TRACER_MOCK_REPLY ?? '这是假模型的固定回复。'
  class MockAdapter extends LlmAdapter {
    providerInfo(provider) { return { id: provider, name: 'Mock' } }
    listModels(provider) { return Promise.resolve([{ provider, id: 'mock', name: 'Mock model', inputModalities: ['text'] }]) }
    async * stream(options) {
      options.signal?.throwIfAborted()
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: reply }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: reply } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  ctx.llm.registerAdapter(['mock'], new MockAdapter())
}
