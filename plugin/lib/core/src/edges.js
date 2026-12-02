/** 上游连边：找出每个环节的输出流进了后续哪些环节的哪些输入段。 */
import { containment, grams } from "./text.js";
const MIN_PART_CHARS = 30;
const MIN_CONTAINMENT = 0.8;
function leaves(value, out) {
    if (typeof value === 'string')
        out.push(value);
    else if (Array.isArray(value))
        value.forEach(v => leaves(v, out));
    else if (typeof value === 'object' && value !== null)
        Object.values(value).forEach(v => leaves(v, out));
}
/** 一段输入里可以独立比对的最小单位：JSON 取字符串叶子，文本取行。只留足够长的。 */
export function unitsOf(text) {
    let units = [];
    const t = text.trim();
    if (t.startsWith('{') || t.startsWith('[')) {
        try {
            leaves(JSON.parse(t), units);
        }
        catch {
            units = [];
        }
    }
    if (units.length === 0)
        units = text.split('\n');
    return units.filter(u => u.replace(/\s+/g, '').length >= MIN_PART_CHARS);
}
/**
 * 靠原文重合连边，两个方向任一成立即可：
 *  - 上游输出的某个片段有 80% 以上出现在下游某段里（下游整段引用了上游）；
 *  - 下游某段有 80% 以上出现在上游输出里（下游拿到的是上游输出的摘录）。
 * 系统指令不参与，它不会是上游输出。
 */
export function linkByText(run) {
    const segGrams = run.stages.map(s => s.segments.map(g => (g.source === 'system' ? undefined : grams(g.text))));
    const edges = [];
    run.stages.forEach((from, i) => {
        const parts = from.outputParts.filter(p => p.replace(/\s+/g, '').length >= MIN_PART_CHARS).map(p => grams(p));
        if (parts.length === 0)
            return;
        const whole = grams(from.output);
        for (let j = i + 1; j < run.stages.length; j++) {
            const to = run.stages[j];
            to.segments.forEach((seg, k) => {
                const g = segGrams[j][k];
                if (!g || g.size === 0)
                    return;
                const excerpt = Math.max(0, ...unitsOf(seg.text).map(u => containment(grams(u), whole)));
                const strength = Math.max(excerpt, ...parts.map(p => containment(p, g)));
                if (strength >= MIN_CONTAINMENT)
                    edges.push({ from: from.id, to: to.id, toSegment: seg.id, via: 'text', strength });
            });
        }
    });
    return edges;
}
