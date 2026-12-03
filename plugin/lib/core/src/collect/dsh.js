/**
 * DeepSeek Harness（dsh）会话日志采集器。
 * 每条 assistant/message 是一次模型调用的回复；它之前所有进入对话的消息（system、user、assistant、tool）是这次调用的输入。
 * 输入被转成 Anthropic Messages 形状的请求体，这样分段逻辑可以和别的来源共用。
 * 它只按「追加」重放日志：会话发生过上下文压缩或改写时，重建出的输入和当时真实发出的请求会有出入（见 unsupportedOps）。
 */
import { readFileSync } from 'node:fs';
import { zstdDecompressSync } from 'node:zlib';
import { segmentsOfRequest } from "./trajectory.js";
const REMINDER = /^\s*<system-reminder>/;
const textOf = (content) => (Array.isArray(content) ? content : []).filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n');
function parseArgs(raw) {
    if (typeof raw !== 'string')
        return raw ?? {};
    try {
        return JSON.parse(raw);
    }
    catch {
        return { raw };
    }
}
function leafStrings(value, out) {
    if (typeof value === 'string')
        out.push(value);
    else if (Array.isArray(value))
        value.forEach(v => leafStrings(v, out));
    else if (typeof value === 'object' && value !== null)
        Object.values(value).forEach(v => leafStrings(v, out));
}
/** 一行一行的 JSON 事件；文件可以是 zstd 压缩的（dsh 的 session.v4.jsonl.zstd）。 */
export function readDshEvents(file) {
    const raw = readFileSync(file);
    // zstd 帧的魔数：28 B5 2F FD。
    const text = raw.length >= 4 && raw.readUInt32LE(0) === 0xfd2fb528 ? zstdDecompressSync(raw).toString('utf8') : raw.toString('utf8');
    const events = [];
    let badLines = 0;
    for (const line of text.split('\n')) {
        if (line.trim() === '')
            continue;
        try {
            const e = JSON.parse(line);
            if (e !== null && typeof e === 'object' && !Array.isArray(e))
                events.push(e);
            else
                badLines++;
        }
        catch {
            badLines++;
        }
    }
    return { events, badLines };
}
/** 这些事件是不是 dsh 的会话日志。 */
export function isDshEvents(events) {
    return events.some(e => e.type === 'session' || e.type === 'assistant/message' || e.type === 'step/start');
}
/**
 * @param events 会话的全部事件，按 seq 先后。
 * @param id 运行的标识，给报告用。
 */
export function collectDsh(events, id) {
    const system = [];
    const messages = [];
    const stages = [];
    let model = null;
    // 工具定义不在对话消息里，在请求头事件里；它是每次请求都带着的固定上下文，常常比系统指令还长。
    let tools = [];
    let unsupportedOps = 0;
    const MESSAGE_TYPES = new Set(['system/message', 'user/message', 'assistant/message', 'tool/result']);
    for (const e of events) {
        if (e.type === 'request/header') {
            model = e.data?.header?.config?.model ?? model;
            if (Array.isArray(e.data?.header?.tools))
                tools = e.data.header.tools;
        }
        if (!MESSAGE_TYPES.has(e.type)) {
            // 其他会改写对话的事件（压缩、回滚）这里不重放。
            if (e.surfaceOp !== undefined && e.surfaceOp !== 'append')
                unsupportedOps++;
            continue;
        }
        if (e.surfaceOp !== undefined && e.surfaceOp !== 'append')
            unsupportedOps++;
        const msg = e.data?.message ?? e.data ?? {};
        if (e.type === 'system/message') {
            const t = textOf(msg.content);
            if (t)
                system.push(t);
        }
        else if (e.type === 'user/message') {
            const t = textOf(msg.content);
            if (t)
                messages.push({ role: 'user', content: [{ type: 'text', text: t }] });
        }
        else if (e.type === 'tool/result') {
            messages.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: msg.toolCallId ?? '', content: textOf(msg.content) }] });
        }
        else {
            const blocks = Array.isArray(msg.content) ? msg.content : [];
            const outputParts = [];
            const content = [];
            for (const b of blocks) {
                if (b.type === 'text' && b.text) {
                    outputParts.push(b.text);
                    content.push({ type: 'text', text: b.text });
                }
                else if (b.type === 'tool-call') {
                    const input = parseArgs(b.arguments);
                    leafStrings(input, outputParts);
                    content.push({ type: 'tool_use', id: b.id ?? '', name: b.name ?? '', input });
                }
                // reasoning 块不算输出，也不会回到后续请求里，这里不取。
            }
            const sid = `s${stages.length + 1}`;
            const input = { model, system: system.map(text => ({ type: 'text', text })), tools, messages: structuredClone(messages) };
            const turn = e.data?.turn;
            const step = e.data?.step;
            stages.push({
                id: sid,
                name: `第${turn ?? '?'}轮 第${step ?? '?'}步${content.some(b => b.type === 'tool_use') ? `（调用 ${content.filter(b => b.type === 'tool_use').map(b => b.name).join('、')}）` : ''}`,
                // dsh 把工作区说明、技能列表等以 <system-reminder> 包着的用户消息送进对话，它们是指令，不是素材。
                segments: segmentsOfRequest(sid, input).map(g => (g.ref?.area === 'message' && REMINDER.test(textOf(messages[g.ref.index]?.content)) ? { ...g, source: 'instruction' } : g)),
                output: outputParts.join('\n'),
                outputParts,
                // 不带 request：这是重建出来的，不保证和当时发出的请求逐字一致，也不是 Anthropic 接口能直接重发的，所以不支持消融。
                meta: { purpose: 'dsh-step', turn: turn ?? null, step: step ?? null, sequence: e.seq ?? null, model },
            });
            if (content.length > 0)
                messages.push({ role: 'assistant', content });
        }
    }
    return { run: { id, origin: 'dsh', stages, edges: [] }, unsupportedOps };
}
export function collectDshFile(file) {
    const { events, badLines } = readDshEvents(file);
    return { ...collectDsh(events, file), badLines };
}
