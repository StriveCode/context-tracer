/**
 * 来源追踪：按轨迹事件的先后，记下每一行文字最早出现在哪个事件里、是作为入参还是出参。
 * 一行文字最早作为某步骤的出参出现，它就是那一步产出的；最早作为入参出现，它就是外部给定的材料。
 * 这是精确匹配（去空白后逐字相同），不靠相似度。
 */
const MIN_UNIT_CHARS = 20;
function leaves(value, out) {
    if (typeof value === 'string')
        out.push(value);
    else if (Array.isArray(value))
        value.forEach(v => leaves(v, out));
    else if (typeof value === 'object' && value !== null)
        Object.values(value).forEach(v => leaves(v, out));
}
/** 把任意值拆成可比对的行：取所有字符串叶子，字符串本身若是 JSON 再展开，按行切，去空白，丢掉过短的。 */
export function unitsOf(value) {
    const strings = [];
    leaves(value, strings);
    const units = [];
    for (const s of strings) {
        const t = s.trim();
        if ((t.startsWith('{') || t.startsWith('[')) && t.length > 2) {
            try {
                units.push(...unitsOf(JSON.parse(t)));
                continue;
            }
            catch {
                // 不是 JSON，按普通文本处理。
            }
        }
        for (const line of s.split('\n')) {
            const u = line.replace(/\s+/g, '');
            if (u.length >= MIN_UNIT_CHARS)
                units.push(u);
        }
    }
    return units;
}
/** @returns 每一行文字的最早出处。 */
export function firstSeen(events) {
    const seen = new Map();
    for (const e of [...events].sort((a, b) => a.sequence - b.sequence)) {
        for (const [kind, value] of [['in', e.input], ['out', e.output]]) {
            if (value === undefined)
                continue;
            for (const u of unitsOf(value)) {
                if (!seen.has(u))
                    seen.set(u, { node: e.node, step: e.step, sequence: e.sequence, kind });
            }
        }
    }
    return seen;
}
