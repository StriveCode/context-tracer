/** 加载污染定义：内置 + 业务自定义，同 id 时自定义覆盖内置。 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
export const POLLUTIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'pollutions');
function readRules(file) {
    if (!existsSync(file))
        return [];
    const raw = parse(readFileSync(file, 'utf8'));
    if (raw == null)
        return [];
    if (!Array.isArray(raw))
        throw new Error(`${file}：顶层必须是列表`);
    return raw.map((r, i) => {
        for (const key of ['id', 'name', 'definition']) {
            if (typeof r?.[key] !== 'string' || r[key] === '')
                throw new Error(`${file} 第 ${i + 1} 条缺少 ${key}`);
        }
        const rule = { severity: 'medium', ...r, detect: r.detect ?? ['judge'] };
        for (const p of rule.phrases ?? []) {
            try {
                new RegExp(p);
            }
            catch {
                throw new Error(`${file} 规则 ${rule.id} 的 phrases 不是合法正则：${p}`);
            }
        }
        return rule;
    });
}
/** @param dir 污染定义目录，默认是本仓库的 pollutions/。 */
export function loadRules(dir = POLLUTIONS_DIR) {
    const byId = new Map();
    for (const rule of readRules(join(dir, 'builtin.yml')))
        byId.set(rule.id, rule);
    for (const rule of readRules(join(dir, 'custom.yml')))
        byId.set(rule.id, rule);
    return [...byId.values()];
}
