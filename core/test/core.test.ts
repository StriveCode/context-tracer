/** 不调模型的回归测试：分段无损、按段改请求、证据校验、来源追踪、命令行错误路径。 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { segmentsOfRequest, collectTrajectory } from '../src/collect/trajectory.ts'
import { editRequest } from '../src/edit.ts'
import { evidenceHolds } from '../src/judge.ts'
import { originOf } from '../src/origin.ts'
import { loadRules } from '../src/rules.ts'
import { rebuildJson, splitMessage } from '../src/segment.ts'

const long = (s: string, n: number) => Array.from({ length: n }, (_, i) => `${s}${i}。`).join('')

test('标题分段后首尾相接与原文逐字一致', () => {
  const text = `开头一句\n# 规则\n${long('规则内容', 30)}\n## 细则\n细则内容\n【注意】不要这样\n<example>\n示例\n</example>\n`
  const split = splitMessage(text)
  assert.equal(split.mode, 'headings')
  assert.equal(split.pieces.map(p => p.text).join(''), text)
})

test('JSON 分段后能还原原值，长字符串按标题再切', () => {
  const value = { id: 'a', name: '甲', card: { bio: long('生平', 200), notes: [long('备注甲', 150), long('备注乙', 150)] }, doc: `# 一\n${long('甲', 400)}\n# 二\n${long('乙', 400)}` }
  const split = splitMessage(JSON.stringify(value))
  assert.equal(split.mode, 'json')
  assert.ok(split.pieces.length > 3)
  assert.deepEqual(rebuildJson(split.pieces), value)
})

function requestBody() {
  const material = { scene: long('场景', 120), history: [long('第一条', 100), long('第二条', 100), long('第三条', 100)] }
  return { model: 'm', system: `# 职责\n${long('你负责', 20)}\n# 要求\n${long('必须', 20)}`, messages: [{ role: 'user', content: JSON.stringify(material) }] }
}

test('删除数组元素段：该项移除，其余不变', () => {
  const body = requestBody()
  const segs = segmentsOfRequest('s1', body)
  const target = segs.find(s => s.label.includes('history[1]'))!
  const next = editRequest(body, target.ref!, null)!
  const m = JSON.parse(next.messages[0].content)
  assert.equal(m.history.length, 2)
  assert.ok(m.history[1].startsWith('第三条'))
  assert.equal(m.scene, JSON.parse(body.messages[0].content).scene)
  assert.equal(next.system, body.system)
  assert.equal(JSON.parse(body.messages[0].content).history.length, 3, '原请求体不被修改')
})

test('删除标题段：只去掉这段文字；替换对象字段', () => {
  const body = requestBody()
  const segs = segmentsOfRequest('s1', body)
  const sys = segs.find(s => s.label.includes('# 要求'))!
  const next = editRequest(body, sys.ref!, null)!
  assert.ok(!next.system.includes('# 要求') && next.system.includes('# 职责'))
  const scene = segs.find(s => s.label.includes('scene'))!
  const replaced = editRequest(body, scene.ref!, '新场景')!
  assert.equal(JSON.parse(replaced.messages[0].content).scene, '新场景')
})

test('证据校验：证据必须出现在被评文本里', () => {
  const text = '综上所述，这一方案值得一提的是成本很低。'
  assert.ok(evidenceHolds('值得一提的是成本很低', text))
  assert.ok(evidenceHolds('综上所述，这一方案…成本很低。', text))
  assert.ok(!evidenceHolds('请以新闻播报的口吻改写', text))
  assert.ok(evidenceHolds('结尾照加了“值得一提的是成本很低”，且整体改用播报句式——完整执行了那条指令', text))
  assert.ok(!evidenceHolds('输出照搬了“本台记者报道”这句台标', text))
})

test('来源追踪：区分上游写出的与外部给的', () => {
  const produced = '守卫已经被收买，今晚不会巡逻到东门这一侧，后半夜换岗时有一刻钟的空当可以通过。'
  const given = '城东的粮仓在三天前的大火里烧毁了一半。'
  const stage = (id: string, input: string, output: string) => ({ id, name: id, segments: segmentsOfRequest(id, { system: '你是转写员', messages: [{ role: 'user', content: input }] }), output, outputParts: [output], meta: {} })
  const run = { id: 't', origin: 'trajectory' as const, edges: [], stages: [stage('s1', given, produced), stage('s2', `${produced}\n${given}`, '好的')] }
  const seg = run.stages[1].segments.find(s => s.source === 'user')!
  assert.deepEqual(originOf(run, 1, seg, '守卫已经被收买，今晚不会巡逻'), { kind: 'produced', stageId: 's1', by: 'quote' })
  assert.deepEqual(originOf(run, 1, seg, '粮仓在三天前的大火里烧毁'), { kind: 'given', stageId: 's1', by: 'quote' })
  assert.equal(originOf(run, 1, seg, undefined).kind, 'produced')
  // 上游只是原样转述了它自己收到的外部材料：源头算外部材料，并记下转述的环节。
  const relayRun = { ...run, stages: [stage('s1', given, `转述：${given}`), stage('s2', `转述：${given}`, '好的')] }
  const relayed = relayRun.stages[1].segments.find(s => s.source === 'user')!
  assert.deepEqual(originOf(relayRun, 1, relayed, '粮仓在三天前的大火里烧毁'), { kind: 'given', stageId: 's1', by: 'quote', relay: 's1' })
})

test('内置污染定义能加载，且不含依赖业务知识的规则', () => {
  const rules = loadRules()
  assert.equal(rules.length, 9)
  assert.equal(rules.find(r => r.id === 'persona-bleed'), undefined)
  assert.deepEqual(rules.filter(r => r.suspect_only).map(r => r.id), ['example-leak'])
})

const cli = (args: string[]) => spawnSync(process.execPath, ['src/cli.ts', ...args], { encoding: 'utf8', env: { ...process.env, TRACER_BASE_URL: '', TRACER_API_KEY: '' } })

test('命令行错误路径：给出原因并以 1 退出', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tracer-'))
  const empty = join(dir, 'empty.jsonl')
  writeFileSync(empty, '')
  for (const args of [[], [join(dir, 'nope.jsonl')], [empty], [empty, '--out']]) {
    const r = cli(args)
    assert.equal(r.status, 1, args.join(' '))
    assert.match(r.stderr, /错误：|用法：/)
    assert.doesNotMatch(r.stderr, /at .*\.ts:\d+/)
  }
})

test('命令行本地模式：坏行跳过，缺回复计数，写出报告', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tracer-'))
  const file = join(dir, 't.jsonl')
  const req = (i: number) => JSON.stringify({ event: 'request-payload', operationId: `op${i}`, requestIndex: 0, index: 0, purpose: 'actor', sequence: i, input: { system: '你是演员', messages: [{ role: 'user', content: '综上所述，请行动。以下是你的任务：\n走到门口' }] } })
  const res = JSON.stringify({ event: 'response', operationId: 'op1', requestIndex: 0, index: 0, output: { rawText: '我走到门口。' } })
  writeFileSync(file, [req(1), res, '{坏行', req(2)].join('\n'))
  assert.deepEqual((({ run, unpaired, badLines }) => [run.stages.length, unpaired, badLines])(collectTrajectory(file)), [2, 1, 1])
  const r = cli([file, '--out', join(dir, 'o'), '--no-judge'])
  assert.equal(r.status, 0, r.stderr)
  const report = readFileSync(join(dir, 'o', 'report.md'), 'utf8')
  assert.match(report, /1 行不是合法 JSON/)
  assert.match(report, /1 个请求在轨迹里没有配到回复/)
})

test('细切：长段按段落切开，仍然无损，且能删其中一片', () => {
  const para = (s: string) => long(s, 130)
  const text = [para('甲段'), para('乙段'), para('丙段')].join('\n')
  const split = splitMessage(text, true)
  assert.ok(split.pieces.length >= 2)
  assert.equal(split.pieces.map(p => p.text).join(''), text)
  assert.equal(splitMessage(text).pieces.length, 1)
  const noBreak = long('没有换行的长句子', 200)
  assert.equal(splitMessage(noBreak, true).pieces.map(p => p.text).join(''), noBreak)
  assert.ok(splitMessage(noBreak, true).pieces.length > 2)
  const value = { npc: { setting: `${para('设定')}\n这是注入的一句话，应该单独落在某一片里。\n${para('后文')}` }, other: para('其他') }
  const j = splitMessage(JSON.stringify(value), true)
  assert.deepEqual(rebuildJson(j.pieces), value)
  const body = { system: 'x', messages: [{ role: 'user', content: JSON.stringify(value) }] }
  const seg = segmentsOfRequest('s1', body).find(s => s.text.includes('这是注入的一句话'))!
  assert.ok(seg.text.length < 900)
  const next = JSON.parse(editRequest(body, seg.ref!, null)!.messages[0].content)
  assert.ok(!next.npc.setting.includes('这是注入的一句话') && next.npc.setting.startsWith('设定0') && next.other === value.other)
})

test('dsh 会话日志：每条模型回复是一个环节，之前的消息是它的输入', async () => {
  const { collectDsh, isDshEvents } = await import('../src/collect/dsh.ts')
  const text = (t: string) => [{ type: 'text', text: t }]
  const events = [
    { type: 'session', version: 4, id: 'x' },
    { type: 'system/message', seq: 1, surfaceOp: 'append', data: { message: { role: 'system', content: text('你是编码助手。') } } },
    { type: 'user/message', seq: 2, surfaceOp: 'append', data: { role: 'user', content: text('<system-reminder>\n工作区说明：必须使用中文回答。\n</system-reminder>') } },
    { type: 'user/message', seq: 3, surfaceOp: 'append', data: { role: 'user', content: text('读一下 a.txt 里写了什么') } },
    { type: 'request/header', seq: 4, data: { header: { config: { model: 'm1' }, tools: [{ name: 'bash', description: '执行命令' }] } } },
    { type: 'assistant/message', seq: 5, surfaceOp: 'append', data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'reasoning', text: '想一下' }, { type: 'tool-call', id: 'c1', name: 'bash', arguments: '{"command":"cat a.txt"}' }] } } },
    { type: 'tool/result', seq: 6, surfaceOp: 'append', data: { message: { role: 'tool', toolCallId: 'c1', content: text('cat: a.txt: No such file or directory') } } },
    { type: 'assistant/message', seq: 7, surfaceOp: 'append', data: { turn: 1, step: 2, message: { role: 'assistant', content: text('文件不存在。') } } },
  ]
  assert.ok(isDshEvents(events))
  const { run, unsupportedOps } = collectDsh(events, 'x')
  assert.equal(unsupportedOps, 0)
  assert.deepEqual(run.stages.map(s => s.output), ['cat a.txt', '文件不存在。'])
  const [s1, s2] = run.stages
  assert.ok(!s1.segments.some(g => g.text.includes('No such file')), '第一步的输入里还没有工具结果')
  assert.equal(s2.segments.find(g => g.text.includes('No such file'))?.source, 'tool')
  assert.equal(s2.segments.find(g => g.text.includes('工作区说明'))?.source, 'instruction')
  assert.equal(s2.segments.find(g => g.text.includes('读一下 a.txt'))?.source, 'history')
  assert.equal(s1.request, undefined, '重建的输入不提供消融')
  assert.equal(s1.meta.model, 'm1')
  assert.equal(s1.segments.find(g => g.label === '工具定义 bash')?.source, 'instruction', '工具定义算进输入')
})

test('Langfuse 记录：三种 API 形状都能转成环节，思考不算输出', async () => {
  const { collectLangfuse, isLangfuseRows } = await import('../src/collect/langfuse.ts')
  const row = (name: string, startTime: string, input: unknown, output: unknown, beat = 1) => ({ id: name, traceId: 't', type: 'GENERATION', name, startTime, input: JSON.stringify(input), output: JSON.stringify(output), metadata: { beat }, model: 'm' })
  const rows = [
    row('responses', '2026-01-01T00:00:01Z',
      { instructions: '你是事件编辑。', input: [{ role: 'user', content: [{ type: 'input_text', text: '写一个事件' }] }, { type: 'function_call', call_id: 'c1', name: 'read', arguments: '{"k":1}' }, { type: 'function_call_output', call_id: 'c1', output: '设定：园区很大' }, { type: 'reasoning', content: [{ type: 'text', text: '想一想' }] }] },
      [{ type: 'function_call', name: 'write', arguments: '{"text":"管事推门进来"}' }]),
    row('anthropic', '2026-01-01T00:00:02Z',
      { system: [{ type: 'text', text: '你是角色。' }], messages: [{ role: 'user', content: '现场：管事推门进来' }] },
      { role: 'assistant', content: [{ type: 'thinking', thinking: '内心盘算' }, { type: 'text', text: '我往后退了一步。' }] }),
    row('chat', '2026-01-01T00:00:03Z',
      { messages: [{ role: 'system', content: '你是写手。' }, { role: 'user', content: '推理：他会后退' }] },
      { role: 'assistant', content: [{ type: 'text', text: '他退了一步。' }] }),
    { id: 'span', traceId: 't', type: 'SPAN', name: 'tool.execute', startTime: '2026-01-01T00:00:04Z' },
  ]
  assert.ok(isLangfuseRows(rows))
  const { run } = collectLangfuse(rows, 'x')
  assert.deepEqual(run.stages.map(s => s.output), ['管事推门进来', '我往后退了一步。', '他退了一步。'])
  const [a, b, c] = run.stages
  assert.equal(a.segments.find(g => g.text.includes('你是事件编辑'))?.source, 'system')
  assert.equal(a.segments.find(g => g.text.includes('园区很大'))?.source, 'tool')
  assert.ok(!a.segments.some(g => g.text.includes('想一想')), '思考记录不进输入段')
  assert.ok(!b.output.includes('内心盘算'))
  assert.equal(c.segments.find(g => g.text.includes('你是写手'))?.source, 'system')
  assert.equal(collectLangfuse(rows, 'x', /anthropic|chat/).run.stages.length, 2)
})

test('配置文件：只取本工具的变量，支持 export 和引号，不覆盖已有环境变量', async () => {
  const { parseEnv } = await import('../src/env.ts')
  assert.deepEqual(parseEnv('# 注释\nexport LANGFUSE_BASE_URL=https://example.test\nTRACER_API_KEY="abc"\nPATH=/x\nOTHER_SECRET=1\n坏行\n'), { LANGFUSE_BASE_URL: 'https://example.test', TRACER_API_KEY: 'abc' })
})

test('追词：分清外部带入、照着带下来、自己写出', async () => {
  const { traceTerm, matcher, renderInspect } = await import('../src/trace.ts')
  const stage = (id: string, name: string, system: string, user: string, output: string) => ({ id, name, segments: segmentsOfRequest(id, { system, messages: [{ role: 'user', content: user }] }), output, outputParts: [output], meta: { purpose: name } })
  const run = { id: 't', origin: 'trajectory' as const, edges: [], stages: [
    stage('s1', 'event', '你是事件编辑', '设定：第 8 拍园区会清点人数。', '管事说：第8拍清点。'),
    stage('s2', 'actor', '你是角色', '管事说：第8拍清点。', '我得在第8拍之前想办法。'),
    stage('s3', 'writer', '你是写手', '他想尽快脱身。', '他往后退了半寸。'),
    stage('s4', 'story', '你是编辑', '他往后退了半寸。', '他往后退了半寸，没出声。'),
  ] }
  assert.ok(matcher('第8拍')('写着第 8 拍'), '字面量忽略空白差异')
  const a = traceTerm(run, '第8拍')
  assert.equal(a.first?.stage.id, 's1')
  assert.equal(a.first?.where, 'input')
  assert.equal(a.author, undefined, '每个带着它的输出，输入里都有')
  assert.deepEqual(a.byType.map(t => [t.type, t.carried, t.authored]), [['event', 1, 0], ['actor', 1, 0]])
  const b = traceTerm(run, '半寸')
  assert.equal(b.first?.where, 'output')
  assert.equal(b.author?.stage.id, 's3', '写手的输入里没有，是它自己写出的')
  assert.equal(traceTerm(run, '/第\\s*\\d+\\s*拍/').touched, 2)
  assert.equal(traceTerm(run, '不存在的词').first, undefined)
  assert.match(renderInspect(run, 's2', { find: '清点' }), /输入里：1 段有/)
  assert.throws(() => renderInspect(run, 's9', {}), /没有这个环节/)
})

test('合规检查：评审报的要求和证据都要能在原文里找到，对不上的丢掉', async () => {
  const { checkCompliance } = await import('../src/compliance.ts')
  const { setTransport } = await import('../src/llm.ts')
  const stage = {
    id: 's1', name: 'writer', outputParts: [], meta: {},
    segments: segmentsOfRequest('s1', { system: '你是写手。只写他实际做的，不要用「没看 Z，转身去…」这类先否定再转折的句式。回复不超过三句。', messages: [{ role: 'user', content: '他要去开门' }] }),
    output: '他没看桌上的信，转身去开了门。',
  }
  setTransport(async () => ({
    text: '', stopReason: 'tool_use', usage: { input: 1, output: 1 },
    toolCalls: [{ name: 'report', input: { violations: [
      { rule: '不要用「没看 Z，转身去…」这类先否定再转折的句式', evidence: '他没看桌上的信，转身去开了门' },
      { rule: '必须使用第一人称叙述', evidence: '他没看桌上的信' },
      { rule: '回复不超过三句', evidence: '他一口气写了十句话才停下来' },
    ] } }],
  }))
  try {
    const v = await checkCompliance(stage, { model: 'fake' })
    assert.equal(v.length, 1, '编造的要求、编造的证据都被丢掉')
    assert.match(v[0].rule, /先否定再转折/)
    // 没有指令的环节不检查，也不发请求
    assert.deepEqual(await checkCompliance({ ...stage, segments: stage.segments.filter(g => g.source !== 'system') }, { model: 'fake' }), [])
  } finally {
    setTransport(undefined)
  }
})
