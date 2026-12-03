/**
 * Langfuse 采集器：把导出的 GENERATION 观测记录（每行一条 JSON）转成运行记录。
 * 每条 GENERATION 是一次模型调用。请求体可能是 OpenAI Responses、OpenAI Chat Completions 或 Anthropic Messages 形状，
 * 这里统一转成 Anthropic Messages 形状再分段。输入是重建过的形状，所以不支持消融。
 */
import { segmentsOfRequest } from "./trajectory.js";
const parse = (v) => {
    if (typeof v !== 'string')
        return v;
    try {
        return JSON.parse(v);
    }
    catch {
        return v;
    }
};
/** 内容块或字符串里的可读文字。 */
function textOf(content) {
    if (typeof content === 'string')
        return content;
    if (!Array.isArray(content))
        return content == null ? '' : JSON.stringify(content);
    return content.map((b) => (typeof b === 'string' ? b : b?.text ?? b?.output_text ?? (b?.type === 'thinking' || b?.type === 'reasoning' ? '' : ''))).filter(Boolean).join('\n');
}
function leafStrings(value, out) {
    if (typeof value === 'string')
        out.push(value);
    else if (Array.isArray(value))
        value.forEach(v => leafStrings(v, out));
    else if (typeof value === 'object' && value !== null)
        Object.values(value).forEach(v => leafStrings(v, out));
}
/** 把各家 API 的请求体转成 { system, tools, messages }（Anthropic Messages 形状）。 */
export function normalizeRequest(raw) {
    const body = parse(raw);
    const system = [];
    const messages = [];
    const pushSystem = (t) => { if (t.trim())
        system.push({ type: 'text', text: t }); };
    let items = [];
    let tools = [];
    if (Array.isArray(body))
        items = body;
    else if (body && typeof body === 'object') {
        const b = body;
        if (typeof b.instructions === 'string')
            pushSystem(b.instructions);
        if (typeof b.system === 'string')
            pushSystem(b.system);
        else if (Array.isArray(b.system))
            pushSystem(textOf(b.system));
        tools = Array.isArray(b.tools) ? b.tools : [];
        const src = b.messages ?? b.input;
        items = Array.isArray(src) ? src : typeof src === 'string' ? [{ role: 'user', content: src }] : [];
    }
    else if (typeof body === 'string')
        items = [{ role: 'user', content: body }];
    for (const it of items) {
        if (!it || typeof it !== 'object')
            continue;
        const kind = it.type ?? (it.role ? 'message' : '');
        if (kind === 'function_call') {
            messages.push({ role: 'assistant', content: [{ type: 'tool_use', id: it.call_id ?? '', name: it.name ?? '', input: parse(it.arguments) ?? {} }] });
        }
        else if (kind === 'function_call_output' || it.role === 'tool') {
            const out = it.output ?? it.content;
            const t = typeof out === 'string' ? out : textOf(out);
            messages.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: it.call_id ?? it.tool_call_id ?? '', content: t }] });
        }
        else if (kind === 'reasoning') {
            // 模型自己的思考记录，不算素材。
        }
        else if (it.role === 'system' || it.role === 'developer') {
            pushSystem(textOf(it.content));
        }
        else if (it.role === 'assistant') {
            const blocks = [];
            const t = textOf(it.content);
            if (t.trim())
                blocks.push({ type: 'text', text: t });
            for (const b of Array.isArray(it.content) ? it.content : []) {
                if (b?.type === 'tool_use' || b?.type === 'toolCall' || (b?.name && b?.arguments !== undefined))
                    blocks.push({ type: 'tool_use', id: b.id ?? '', name: b.name ?? '', input: parse(b.arguments ?? b.input) ?? {} });
            }
            for (const c of Array.isArray(it.tool_calls) ? it.tool_calls : [])
                blocks.push({ type: 'tool_use', id: c.id ?? '', name: c.function?.name ?? '', input: parse(c.function?.arguments) ?? {} });
            if (blocks.length)
                messages.push({ role: 'assistant', content: blocks });
        }
        else if (it.role === 'user') {
            const t = textOf(it.content);
            const results = (Array.isArray(it.content) ? it.content : []).filter((b) => b?.type === 'tool_result');
            for (const r of results)
                messages.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: r.tool_use_id ?? '', content: textOf(r.content) }] });
            if (t.trim())
                messages.push({ role: 'user', content: [{ type: 'text', text: t }] });
        }
    }
    return { system, tools: tools.map((t) => ({ name: t?.name ?? t?.function?.name ?? '', ...t })), messages };
}
/** 回复里的全部文字：正文和工具调用参数，不含思考。 */
export function outputParts(raw) {
    const body = parse(raw);
    const out = [];
    const items = Array.isArray(body) ? body : body && typeof body === 'object' ? [body] : [];
    if (typeof body === 'string')
        return [body];
    for (const it of items) {
        if (it.type === 'reasoning')
            continue;
        if (it.type === 'function_call')
            leafStrings(parse(it.arguments), out);
        const blocks = Array.isArray(it.content) ? it.content : typeof it.content === 'string' ? [{ type: 'text', text: it.content }] : [];
        for (const b of blocks) {
            if (b?.type === 'thinking' || b?.type === 'reasoning')
                continue;
            if (typeof b?.text === 'string' && b.text)
                out.push(b.text);
            else if (b?.arguments !== undefined || b?.input !== undefined)
                leafStrings(parse(b.arguments ?? b.input), out);
        }
    }
    return out;
}
/**
 * 同一个调用名下面常常混着几种不同的任务（系统指令不同）。取系统指令的第一句当任务名，
 * 这样报告能按任务分开统计，--only 也能只挑其中一种。
 */
function taskOf(system) {
    const first = String(system[0]?.text ?? '').trim().split(/[。\n]/)[0].replace(/^你是(一[档个名位])?/, '').replace(/[，,：:].*$/, '').trim();
    return first.slice(0, 18);
}
/** 这些行是不是 Langfuse 的观测记录。 */
export function isLangfuseRows(rows) {
    return rows.some(r => typeof r.traceId === 'string' && typeof r.type === 'string' && 'startTime' in r);
}
/**
 * @param rows 导出的观测记录。只取 type 为 GENERATION 的。
 * @param only 只保留名称匹配这个正则的调用；不传则全部保留。
 */
export function collectLangfuse(rows, id, only) {
    const gens = rows.filter(r => r.type === 'GENERATION').sort((a, b) => String(a.startTime).localeCompare(String(b.startTime)));
    const stages = [];
    let skipped = 0;
    // 环节编号按全部调用的先后排，不受 --only 影响：这样不管评审时挑了哪些环节，同一次调用的编号始终一样。
    let seq = 0;
    for (const r of gens) {
        seq++;
        const body = normalizeRequest(r.input);
        const md0 = r.metadata ?? {};
        const task = taskOf(body.system);
        const kind = task ? `${r.name}〔${task}〕` : String(r.name);
        const label = `${kind}${md0.beat == null ? '' : ` 第${md0.beat}拍`}`;
        // --only 匹配的是带任务名和拍次的完整名称，如「snow-core.story.model〔互动小说的出题编辑〕 第4拍」。
        if (only && !only.test(label)) {
            skipped++;
            continue;
        }
        const sid = `s${seq}`;
        const parts = outputParts(r.output);
        const md = r.metadata ?? {};
        stages.push({
            id: sid,
            name: label,
            segments: segmentsOfRequest(sid, body),
            output: parts.join('\n'),
            outputParts: parts,
            meta: { purpose: kind, beat: md.beat ?? null, sequence: seq, model: r.model ?? null, observationId: r.id ?? null, traceId: r.traceId ?? null },
        });
    }
    return { run: { id, origin: 'native', stages, edges: [] }, skipped };
}
