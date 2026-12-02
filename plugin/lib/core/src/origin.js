/** 来源追踪：一段嫌疑输入里的文字，最早是哪个环节写出来的。靠原文比对，不调模型。 */
import { unitsOf } from "./edges.js";
import { containment, grams } from "./text.js";
const squash = (t) => t.replace(/\s+/g, '').replace(/…$/, '');
const MIN_QUOTE = 8;
const MIN_CONTAINMENT = 0.8;
/**
 * @param stageIndex 嫌疑段所在环节在 run.stages 里的下标。
 * @param evidence 评审或词句规则给出的证据原句；能在段里逐字找到时按它追，否则按整段追。
 */
export function originOf(run, stageIndex, seg, evidence) {
    const earlier = run.stages.slice(0, stageIndex);
    const needle = evidence ? squash(evidence) : '';
    if (needle.length >= MIN_QUOTE && squash(seg.text).includes(needle)) {
        const producer = earlier.find(s => squash(s.output).includes(needle));
        const first = earlier.find(s => s.segments.some(g => g.source !== 'system' && squash(g.text).includes(needle)));
        // 上游环节的输出里有这句话，但它的输入里也有：它只是原样转述，真正的源头是更早带进来的外部材料。
        if (producer && first && earlier.indexOf(first) <= earlier.indexOf(producer))
            return { kind: 'given', stageId: first.id, by: 'quote', relay: producer.id };
        if (producer)
            return { kind: 'produced', stageId: producer.id, by: 'quote' };
        return { kind: 'given', stageId: first?.id ?? run.stages[stageIndex].id, by: 'quote' };
    }
    const units = unitsOf(seg.text).map(u => grams(u)).filter(g => g.size > 0);
    if (units.length > 0) {
        for (const s of earlier) {
            const out = grams(s.output);
            if (out.size > 0 && units.some(u => containment(u, out) >= MIN_CONTAINMENT))
                return { kind: 'produced', stageId: s.id, by: 'overlap' };
        }
    }
    const whole = squash(seg.text);
    const first = earlier.find(s => s.segments.some(g => g.source !== 'system' && squash(g.text) === whole));
    return { kind: 'given', stageId: first?.id ?? run.stages[stageIndex].id, by: 'overlap' };
}
