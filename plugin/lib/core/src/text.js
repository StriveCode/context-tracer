/** 文本度量：token 估算与原文重合度。都是近似值，只用于排序和找嫌疑。 */
const CJK = /[㐀-鿿豈-﫿]/g;
/** 粗略估算 token 数：汉字按 1 个，其余按 4 个字符 1 个。 */
export function estimateTokens(text) {
    const cjk = text.match(CJK)?.length ?? 0;
    return cjk + Math.ceil((text.length - cjk) / 4);
}
const GRAM = 6;
const MAX_GRAMS = 30000;
/** 去空白、转小写后的字符 n-gram 集合；超长文本等距抽样。 */
export function grams(text) {
    const s = text.replace(/\s+/g, '').toLowerCase();
    const out = new Set();
    const total = s.length - GRAM + 1;
    if (total <= 0)
        return out;
    const stride = Math.max(1, Math.ceil(total / MAX_GRAMS));
    for (let i = 0; i < total; i += stride)
        out.add(s.slice(i, i + GRAM));
    return out;
}
/** a 的 n-gram 有多大比例出现在 b 里（0-1）。 */
export function containment(a, b) {
    if (a.size === 0)
        return 0;
    let n = 0;
    for (const g of a)
        if (b.has(g))
            n++;
    return n / a.size;
}
/** 找出 a、b 共有的最长原文片段，用作证据。 */
export function sharedSnippet(a, b, minLen = 8, maxLen = 60) {
    const hay = b.replace(/\s+/g, '');
    const src = a.replace(/\s+/g, '');
    let best = '';
    for (let i = 0; i + minLen <= src.length; i += 2) {
        if (!hay.includes(src.slice(i, i + minLen)))
            continue;
        let len = minLen;
        while (len < maxLen && i + len < src.length && hay.includes(src.slice(i, i + len + 1)))
            len++;
        if (len > best.length)
            best = src.slice(i, i + len);
        i += len;
    }
    return best || undefined;
}
export function clip(text, max = 80) {
    const s = text.replace(/\s+/g, ' ').trim();
    return s.length > max ? `${s.slice(0, max)}…` : s;
}
