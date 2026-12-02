/**
 * JSONL 运行日志（trajectory.jsonl）采集器。格式说明见 core/README.md「输入格式」。
 * request-payload 事件是实际请求体（Anthropic Messages 格式），response 事件是回复；
 * 两者按 operationId + requestIndex + index 配对。
 */
import { readFileSync } from 'node:fs';
import { PURPOSE } from "../llm.js";
import { splitMessage } from "../segment.js";
/** 素材区的长段是否再按段落细切。TRACER_FINE=0 关掉。editRequest 用同一个开关，两边必须一致。 */
export const FINE = process.env.TRACER_FINE !== '0';
const key = (e) => `${e.operationId}|${e.requestIndex}|${e.index}`;
function leafStrings(value, out) {
    if (typeof value === 'string')
        out.push(value);
    else if (Array.isArray(value))
        value.forEach(v => leafStrings(v, out));
    else if (typeof value === 'object' && value !== null)
        Object.values(value).forEach(v => leafStrings(v, out));
}
/**
 * 把一个 Anthropic Messages 请求体切成输入段。
 * @param onBlock 每个文本块切分后的明细回调，用于校验分段是否无损。
 */
export function segmentsOfRequest(id, input, onBlock) {
    const segments = [];
    const addText = (where, source, text, at) => {
        const split = splitMessage(text, FINE && at.area === 'message');
        onBlock?.({ stageId: id, where, mode: split.mode, chars: text.length, pieces: split.pieces, original: text });
        split.pieces.forEach((piece, pi) => {
            if (piece.text.trim() === '')
                return;
            segments.push({ id: `${id}.${segments.length + 1}`, source, label: piece.path ? `${where} › ${piece.path}` : where, text: piece.text, ref: { ...at, piece: pi } });
        });
    };
    const system = typeof input.system === 'string' ? [{ type: 'text', text: input.system }] : input.system ?? [];
    system.forEach((b, i) => addText(system.length > 1 ? `system[${i}]` : 'system', 'system', b.text ?? '', { area: 'system', index: i }));
    for (const tool of Array.isArray(input.tools) ? input.tools : []) {
        segments.push({ id: `${id}.${segments.length + 1}`, source: 'instruction', label: `工具定义 ${tool.name}`, text: JSON.stringify(tool) });
    }
    const messages = input.messages ?? [];
    messages.forEach((m, mi) => {
        const blocks = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content;
        const last = mi === messages.length - 1;
        blocks.forEach((b, bi) => {
            const where = `${m.role}[${mi}]${blocks.length > 1 ? `.${bi}` : ''}`;
            // 只有最后一条用户消息是本次调用新给的材料，之前的都是本环节内部的对话历史。
            const source = m.role === 'user' && last ? 'user' : 'history';
            const at = { area: 'message', index: mi, block: bi };
            if (b.type === 'text')
                addText(where, source, b.text ?? '', at);
            else if (b.type === 'tool_result')
                addText(`${where} 工具结果`, 'tool', typeof b.content === 'string' ? b.content : JSON.stringify(b.content), at);
            else
                addText(`${where} ${b.type}`, 'history', JSON.stringify(b.input ?? b), at);
        });
    });
    return segments;
}
/**
 * @param file trajectory.jsonl 的路径。
 * @returns 运行记录，以及每个文本块的分段明细（供校验分段是否无损）。
 */
/** 只记录了步骤入参、没有记录请求体的模型调用步骤。它们也转成环节，但输入只是入参，不是实际发给模型的 prompt。 */
const ARG_ONLY_STEPS = (process.env.TRACER_ARG_STEPS ?? 'agent.actorWrite').split(',').filter(Boolean);
/** 入参里这些键是运行控制信息，不是给模型看的内容。 */
const ARG_SKIP_KEYS = new Set(['scope', 'operationId', 'signal', 'maxUnits', 'maxOutputTokens', 'repair']);
export function collectTrajectory(file) {
    let badLines = 0;
    const events = [];
    for (const line of readFileSync(file, 'utf8').split('\n')) {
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
            // 轨迹可能在写入中途被截断；坏行跳过并计数，由调用方报告。
            badLines++;
        }
    }
    const responses = new Map(events.filter(e => e.event === 'response').map(e => [key(e), e]));
    const stages = [];
    const checks = [];
    let unpaired = 0;
    // 本工具自己的评审调用若被记进了轨迹，不当成环节。
    const isOwn = (e) => e.purpose === PURPOSE;
    for (const req of events.filter(e => e.event === 'request-payload' && !isOwn(e))) {
        const id = `s${stages.length + 1}`;
        const input = req.input;
        const segments = segmentsOfRequest(id, input, c => checks.push(c));
        const res = responses.get(key(req));
        if (!res)
            unpaired++;
        const outputParts = [];
        if (res?.output?.rawText)
            outputParts.push(res.output.rawText);
        for (const call of res?.output?.toolCalls ?? [])
            leafStrings(call.arguments, outputParts);
        stages.push({
            id,
            request: input,
            name: `${req.purpose}${req.actorId ? `:${req.actorId}` : ''}${req.round == null ? '' : ` 第${req.round}轮`}`,
            segments,
            output: outputParts.join('\n'),
            outputParts,
            meta: {
                purpose: req.purpose ?? null,
                actorId: req.actorId ?? null,
                round: req.round ?? null,
                operationId: req.operationId ?? null,
                sequence: req.sequence ?? null,
                model: input.model ?? null,
            },
        });
    }
    // 没有请求体的模型步骤：用 started 的入参和 finished 的出参拼成环节，排到它实际发生的位置。
    const withPayload = new Set(events.filter(e => e.event === 'request-payload').map(e => e.operationId));
    let argOnly = 0;
    for (const start of events.filter(e => e.event === 'started' && ARG_ONLY_STEPS.includes(e.step) && !withPayload.has(e.operationId))) {
        const end = events.find(e => e.event === 'finished' && e.step === start.step && e.spanId === start.spanId);
        const id = `a${++argOnly}`;
        const segments = [];
        const arg = Array.isArray(start.input) ? start.input[0] : start.input;
        for (const [k, v] of Object.entries(arg ?? {})) {
            if (ARG_SKIP_KEYS.has(k))
                continue;
            const text = typeof v === 'string' ? v : JSON.stringify(v);
            if (!text || text === '[]' || text === 'null')
                continue;
            const split = splitMessage(text, FINE);
            for (const piece of split.pieces) {
                if (piece.text.trim() === '')
                    continue;
                segments.push({ id: `${id}.${segments.length + 1}`, source: 'user', label: piece.path ? `入参 ${k} › ${piece.path}` : `入参 ${k}`, text: piece.text });
            }
        }
        const outputParts = [];
        leafStrings(end?.output, outputParts);
        stages.push({
            id,
            name: `${String(start.step).replace(/^agent\./, '')}${start.actorId ? `:${start.actorId}` : ''}${start.round == null ? '' : ` 第${start.round}轮`}（仅入参）`,
            segments,
            output: outputParts.filter(t => t.length >= 8).join('\n'),
            outputParts,
            meta: { purpose: start.step, actorId: start.actorId ?? null, round: start.round ?? null, operationId: start.operationId ?? null, sequence: start.sequence ?? null, model: null, argOnly: 1 },
        });
    }
    stages.sort((a, b) => Number(a.meta.sequence ?? 0) - Number(b.meta.sequence ?? 0));
    return { run: { id: file, origin: 'trajectory', stages, edges: [] }, checks, unpaired, badLines };
}
