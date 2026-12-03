/** 对一份运行记录做完整诊断：逐环节检测，返回各环节结果。命令行和 dsh 插件都用它。 */
import { checkCompliance } from "./compliance.js";
import { detectStage, dutyOf } from "./detect.js";
export async function diagnose(run, rules, opts) {
    // 系统指令相同的环节放在一组里依次检测，后面的环节可以复用前面评过的段；不同组之间并行。
    const groups = new Map();
    for (const st of run.stages)
        groups.set(dutyOf(st), [...(groups.get(dutyOf(st)) ?? []), st]);
    const results = [];
    const failed = [];
    let done = 0;
    await Promise.all([...groups.values()].map(async (stages) => {
        for (const stage of stages) {
            try {
                const [det, violations] = await Promise.all([
                    detectStage(stage, rules, { useJudge: opts.useJudge, cacheDir: opts.cacheDir }),
                    // 合规检查失败不影响污染检测的结果。
                    opts.useJudge && opts.compliance !== false ? checkCompliance(stage, { cacheDir: opts.cacheDir }).catch(() => undefined) : Promise.resolve(undefined),
                ]);
                results.push({ stage, output: det.output, suspects: det.suspects, violations });
            }
            catch (e) {
                // 单个环节失败不丢掉其余环节的结果。
                failed.push({ stage: `${stage.id} ${stage.name}`, error: String(e instanceof Error ? e.message : e).slice(0, 200) });
                results.push({ stage, output: {}, suspects: [] });
            }
            opts.onStage?.(++done, run.stages.length, stage);
        }
    }));
    results.sort((a, b) => run.stages.indexOf(a.stage) - run.stages.indexOf(b.stage));
    return { results, failed };
}
/** 摘要里用的计数：同一环节的同一类污染算一处。 */
export function countGroups(results, status) {
    return results.reduce((n, r) => n + new Set(r.suspects.filter(s => s.status === status).map(s => s.ruleId)).size, 0);
}
