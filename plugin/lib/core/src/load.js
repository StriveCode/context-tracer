/** 读入一份运行记录：自动识别 JSONL 运行日志、DeepSeek Harness 会话日志、Langfuse 导出。命令行的各个子命令共用。 */
import { collectDsh, isDshEvents, readDshEvents } from "./collect/dsh.js";
import { collectLangfuse, isLangfuseRows } from "./collect/langfuse.js";
import { collectTrajectory } from "./collect/trajectory.js";
/** @param only 只保留名称匹配的调用。环节编号不受它影响。 */
export function loadRun(file, only) {
    const raw = readDshEvents(file);
    if (isLangfuseRows(raw.events)) {
        const l = collectLangfuse(raw.events, file, only);
        return { run: l.run, kind: 'langfuse', unpaired: 0, badLines: raw.badLines, unsupportedOps: 0, skipped: l.skipped };
    }
    if (isDshEvents(raw.events)) {
        const d = collectDsh(raw.events, file);
        const kept = only ? d.run.stages.filter(s => only.test(s.name)) : d.run.stages;
        return { run: { ...d.run, stages: kept }, kind: 'dsh', unpaired: 0, badLines: raw.badLines, unsupportedOps: d.unsupportedOps, skipped: d.run.stages.length - kept.length };
    }
    const t = collectTrajectory(file);
    const kept = only ? t.run.stages.filter(s => only.test(s.name)) : t.run.stages;
    return { run: { ...t.run, stages: kept }, kind: 'trajectory', unpaired: t.unpaired, badLines: t.badLines, unsupportedOps: 0, skipped: t.run.stages.length - kept.length };
}
