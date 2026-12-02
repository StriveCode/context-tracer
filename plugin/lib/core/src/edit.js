/** 按段修改请求体：删除或替换某一个输入段，其余原样保留。只支持 Anthropic Messages 格式的请求体。 */
import { FINE } from "./collect/trajectory.js";
import { splitMessage } from "./segment.js";
function blockOf(body, ref) {
    if (ref.area === 'system') {
        if (typeof body.system === 'string')
            return { get: () => body.system, set: v => { body.system = v; } };
        const b = body.system[ref.index];
        return { get: () => b.text, set: v => { b.text = v; } };
    }
    const m = body.messages[ref.index];
    if (typeof m.content === 'string')
        return { get: () => m.content, set: v => { m.content = v; } };
    const b = m.content[ref.block ?? 0];
    if (b.type === 'text')
        return { get: () => b.text, set: v => { b.text = v; } };
    if (b.type === 'tool_result') {
        if (typeof b.content === 'string')
            return { get: () => b.content, set: v => { b.content = v; } };
        return { get: () => JSON.stringify(b.content), set: v => { b.content = JSON.parse(v); } };
    }
    // tool_use 等：段文本是 input 的 JSON。
    return { get: () => JSON.stringify(b.input ?? b), set: v => { b.input = JSON.parse(v); } };
}
const emptyLike = (v) => (typeof v === 'string' ? '' : Array.isArray(v) ? [] : typeof v === 'object' && v !== null ? {} : null);
function tokensOf(path) {
    return [...path.matchAll(/([^.[\]]+)|\[(\d+)\]/g)].map(m => (m[2] !== undefined ? Number(m[2]) : m[1]));
}
/**
 * @param replacement null 表示删除。删除的含义：数组元素整项移除；对象字段置为同类型的空值（保持结构）；
 *   标题切出的段直接去掉这段文字。
 * @returns 新的请求体；不支持修改的段（小字段合并段）返回 undefined。
 */
export function editRequest(body, ref, replacement) {
    const next = structuredClone(body);
    const block = blockOf(next, ref);
    const original = block.get();
    const split = splitMessage(original, FINE && ref.area === 'message');
    const piece = split.pieces[ref.piece];
    if (!piece)
        throw new Error(`段不存在：${JSON.stringify(ref)}`);
    if (split.mode !== 'json') {
        block.set(split.pieces.map((p, i) => (i === ref.piece ? replacement ?? '' : p.text)).join(''));
        return next;
    }
    const root = JSON.parse(original);
    const path = piece.jsonPath ?? piece.path;
    const tokens = tokensOf(path);
    if (tokens[tokens.length - 1] === '*')
        return undefined;
    let parent = { root };
    let keyInParent = 'root';
    for (const t of tokens) {
        parent = parent[keyInParent];
        keyInParent = t;
    }
    const holder = tokens.length === 0 ? undefined : parent;
    const current = holder ? holder[keyInParent] : root;
    let value;
    if (piece.jsonPath !== undefined) {
        // 长字符串里按标题切出的一片：只动这一片。
        const parts = split.pieces.filter(p => p.jsonPath === piece.jsonPath);
        value = parts.map(p => (p === piece ? replacement ?? '' : p.text)).join('');
    }
    else if (replacement === null) {
        if (holder && Array.isArray(holder)) {
            holder.splice(keyInParent, 1);
            block.set(serializeLike(original, root));
            return next;
        }
        value = emptyLike(current);
    }
    else if (typeof current === 'string')
        value = replacement;
    else {
        try {
            value = JSON.parse(replacement);
        }
        catch {
            value = replacement;
        }
    }
    if (!holder) {
        block.set(serializeLike(original, value));
        return next;
    }
    holder[keyInParent] = value;
    block.set(serializeLike(original, root));
    return next;
}
function serializeLike(original, value) {
    return /^[\[{]\s*\n/.test(original.trim()) ? JSON.stringify(value, null, 2) : JSON.stringify(value);
}
