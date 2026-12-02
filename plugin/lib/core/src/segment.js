/**
 * 消息内分段。按顺序尝试：整条是 JSON → 按键路径展开；有标题标记 → 按标记切；否则整条一段。
 * 标题切分保证各段原文首尾相接后与原文逐字一致。
 */
/** 序列化后不超过这个长度的对象或数组不再往下展开。 */
const JSON_KEEP_WHOLE = 1200;
/** 展开对象时，短于这个长度的字段合并成一段，避免把 id、姓名这类字段各自成段。 */
const JSON_SMALL_FIELD = 80;
const JSON_MAX_DEPTH = 6;
/** 长于这个长度的字符串叶子再尝试按标题标记切开。 */
const JSON_LONG_STRING = 1500;
/** 细切时，长于这个长度又没有标题标记的文字按段落再切。一句话的污染淹在长段里时，评审容易漏。 */
const FINE_LONG = 800;
/** 细切出的每片至少这么长，免得切得太碎。 */
const FINE_MIN = 300;
/** 按行（没有换行时按句末标点）切成若干片，各片首尾相接与原文逐字一致。切不出两片时返回 undefined。 */
function splitParagraphs(text) {
    if (text.length <= FINE_LONG)
        return undefined;
    const units = text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
    const atoms = units.flatMap(u => (u.length > FINE_LONG ? u.match(/[^。！？!?]*[。！？!?]+[”’」』）)]*\s*|[^。！？!?]+$/g) ?? [u] : [u]));
    const chunks = [];
    let current = '';
    for (const a of atoms) {
        current += a;
        if (current.length >= FINE_MIN) {
            chunks.push(current);
            current = '';
        }
    }
    if (current) {
        if (chunks.length > 0 && current.length < FINE_MIN / 2)
            chunks[chunks.length - 1] += current;
        else
            chunks.push(current);
    }
    if (chunks.length < 2)
        return undefined;
    return chunks.map((t, i) => ({ path: `第${i + 1}片`, text: t }));
}
/** 标题切分；fine 时过长的片再按段落切，没有标题的长文字直接按段落切。 */
function splitText(text, fine) {
    const byHeading = splitHeadings(text);
    if (!fine)
        return byHeading;
    if (!byHeading)
        return splitParagraphs(text);
    return byHeading.flatMap(p => splitParagraphs(p.text)?.map(q => ({ path: `${p.path} › ${q.path}`, text: q.text })) ?? [p]);
}
function expandJson(value, path, depth, out, fine = false) {
    const isContainer = typeof value === 'object' && value !== null;
    const serialized = typeof value === 'string' ? value : JSON.stringify(value);
    if (typeof value === 'string' && value.length > (fine ? FINE_LONG : JSON_LONG_STRING)) {
        const parts = splitText(value, fine);
        if (parts) {
            for (const part of parts)
                out.push({ path: `${path} › ${part.path}`, text: part.text, jsonPath: path });
            return;
        }
    }
    if (!isContainer || depth >= JSON_MAX_DEPTH || serialized.length <= (fine ? FINE_LONG : JSON_KEEP_WHOLE)) {
        out.push({ path, text: serialized ?? '', value });
        return;
    }
    if (Array.isArray(value)) {
        if (value.length === 0)
            out.push({ path, text: '[]', value });
        value.forEach((v, i) => expandJson(v, `${path}[${i}]`, depth + 1, out, fine));
        return;
    }
    const entries = Object.entries(value);
    if (entries.length === 0)
        out.push({ path, text: '{}', value });
    const size = (v) => (typeof v === 'string' ? v.length : JSON.stringify(v)?.length ?? 0);
    const small = entries.filter(([, v]) => size(v) < JSON_SMALL_FIELD);
    if (small.length > 1) {
        const merged = Object.fromEntries(small);
        out.push({ path: `${path ? `${path}.` : ''}*`, text: JSON.stringify(merged), value: merged });
    }
    for (const [k, v] of entries) {
        if (small.length > 1 && small.some(([sk]) => sk === k))
            continue;
        expandJson(v, path ? `${path}.${k}` : k, depth + 1, out, fine);
    }
}
const HEADING = /^(#{1,6})\s+\S/;
const BRACKET = /^【[^】\n]{1,30}】/;
const XML_OPEN = /^<([A-Za-z_][\w-]*)>\s*$/;
/** 带圈序号开头的段落，如「①场景：」。 */
const CIRCLED = /^[\u2460-\u2473]\s*[^\s：:]{1,12}[：:]?/;
function splitHeadings(text) {
    const lines = text.split('\n');
    const stack = [];
    const pieces = [];
    let current = { path: '（开头）', lines: [] };
    let markers = 0;
    let inFence = false;
    for (const line of lines) {
        const t = line.trim();
        if (t.startsWith('```'))
            inFence = !inFence;
        let path;
        const h = inFence ? null : HEADING.exec(t);
        if (h) {
            const level = h[1].length;
            while (stack.length > 0 && stack[stack.length - 1].level >= level)
                stack.pop();
            stack.push({ level, title: t.slice(0, 40) });
            path = stack.map(s => s.title).join(' › ');
        }
        else if (!inFence && (BRACKET.test(t) || XML_OPEN.test(t))) {
            const title = BRACKET.exec(t)?.[0] ?? t;
            path = [...stack.map(s => s.title), title].join(' › ');
        }
        else if (!inFence && CIRCLED.test(t)) {
            const title = CIRCLED.exec(t)[0];
            path = [...stack.map(s => s.title), title].join(' › ');
        }
        if (path !== undefined) {
            markers++;
            if (current.lines.length > 0)
                pieces.push({ path: current.path, text: current.lines.join('\n') });
            current = { path, lines: [line] };
        }
        else
            current.lines.push(line);
    }
    if (current.lines.length > 0)
        pieces.push({ path: current.path, text: current.lines.join('\n') });
    if (markers < 2)
        return undefined;
    // 段与段之间原本由换行分隔：把换行并入前一段，使拼接后逐字还原。
    return pieces.map((p, i) => (i < pieces.length - 1 ? { ...p, text: `${p.text}\n` } : p));
}
/** @param fine 细切：长段再按段落切。素材（消息区）用，系统指令不用。 */
export function splitMessage(text, fine = false) {
    const trimmed = text.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
        try {
            const parsed = JSON.parse(trimmed);
            const pieces = [];
            expandJson(parsed, '', 0, pieces, fine);
            if (pieces.length > 1)
                return { mode: 'json', pieces };
            // 合法 JSON 但不值得展开：整条一段。不能按段落去切序列化后的文本，删掉一片会得到坏 JSON。
            if (typeof parsed === 'object' && parsed !== null)
                return { mode: 'whole', pieces: [{ path: '', text }] };
        }
        catch {
            // 不是合法 JSON，继续尝试标题切分。
        }
    }
    const byHeading = splitText(text, fine);
    if (byHeading)
        return { mode: 'headings', pieces: byHeading };
    return { mode: 'whole', pieces: [{ path: '', text }] };
}
/** 由 JSON 展开的段还原出原值，用于校验展开没有丢内容。 */
export function rebuildJson(pieces) {
    if (pieces.length === 1 && pieces[0].path === '')
        return pieces[0].value;
    let root;
    const merged = [];
    for (const p of pieces) {
        const prev = merged[merged.length - 1];
        if (p.jsonPath !== undefined && prev?.jsonPath === p.jsonPath)
            prev.value = `${prev.value}${p.text}`;
        else
            merged.push(p.jsonPath !== undefined ? { ...p, path: p.jsonPath, value: p.text } : p);
    }
    if (merged.length === 1 && merged[0].path === '')
        return merged[0].value;
    for (const p of merged) {
        const tokens = [...p.path.matchAll(/([^.[\]]+)|\[(\d+)\]/g)].map(m => (m[2] !== undefined ? Number(m[2]) : m[1]));
        if (root === undefined)
            root = typeof tokens[0] === 'number' ? [] : {};
        let node = root;
        tokens.forEach((tok, i) => {
            if (tok === '*')
                Object.assign(node, p.value);
            else if (i === tokens.length - 1)
                node[tok] = p.value;
            else {
                if (node[tok] === undefined)
                    node[tok] = typeof tokens[i + 1] === 'number' ? [] : {};
                node = node[tok];
            }
        });
    }
    return root;
}
