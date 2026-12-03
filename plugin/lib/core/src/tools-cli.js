/**
 * 不调模型的两个子命令，由 cli.ts 分发。
 *  trace   <记录文件> --term <词或 /正则/> [--only <名称正则>] [--out <目录>]
 *  inspect <记录文件> --stage <环节编号> [--segment <段号>] [--find <词或 /正则/>] [--max <字数>]
 */
import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { loadRun } from "./load.js";
import { renderInspect, renderTrace, traceTerm } from "./trace.js";
const cmd = process.argv[2];
const args = process.argv.slice(3);
const USAGE = cmd === 'trace'
    ? '用法：node src/cli.ts trace <记录文件> --term <词或 /正则/> [--only <名称正则>] [--out <目录>]'
    : '用法：node src/cli.ts inspect <记录文件> --stage <环节编号> [--segment <段号>] [--find <词或 /正则/>] [--max <字数>]';
function fail(message) {
    console.error(`错误：${message}`);
    process.exit(1);
}
const VALUE_FLAGS = ['--term', '--only', '--out', '--stage', '--segment', '--find', '--max'];
const flag = (name) => {
    const at = args.indexOf(name);
    if (at < 0)
        return undefined;
    if (args[at + 1] === undefined)
        fail(`${name} 后面要跟值。${USAGE}`);
    return args[at + 1];
};
const file = args.find((a, i) => !a.startsWith('--') && !VALUE_FLAGS.includes(args[i - 1]));
if (!file)
    fail(USAGE);
if (!existsSync(file) || !statSync(file).isFile())
    fail(`找不到记录文件：${file}`);
const only = flag('--only');
const { run } = loadRun(file, only ? new RegExp(only) : undefined);
if (run.stages.length === 0)
    fail(`${file} 里没有找到模型调用。`);
try {
    if (cmd === 'trace') {
        const term = flag('--term') ?? fail(USAGE);
        const text = renderTrace(run, traceTerm(run, term));
        const out = flag('--out');
        if (out) {
            mkdirSync(resolve(out), { recursive: true });
            const path = join(resolve(out), `trace-${term.replace(/[^\w一-龥]+/g, '_').slice(0, 30)}.md`);
            writeFileSync(path, text);
            console.error(`已写到 ${path}`);
        }
        console.log(text);
    }
    else {
        const stage = flag('--stage') ?? fail(USAGE);
        const max = flag('--max');
        console.log(renderInspect(run, stage, { segmentId: flag('--segment'), find: flag('--find'), max: max ? Number(max) : undefined }));
    }
}
catch (e) {
    fail(String(e instanceof Error ? e.message : e));
}
