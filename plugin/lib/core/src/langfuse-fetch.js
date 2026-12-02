/**
 * 从 Langfuse 导出某一局（或任意 metadata 条件）的全部模型调用，存成 cli.ts 能读的 jsonl。
 * 用法：node src/langfuse-fetch.ts --key gameId --value <值> --out <文件.jsonl>
 * 需要 LANGFUSE_BASE_URL、LANGFUSE_PUBLIC_KEY、LANGFUSE_SECRET_KEY：设成环境变量，或写进本机的配置文件（见 env.ts、.env.example）。
 * 走的是 /api/public/v2/observations（只收事件模式的 Langfuse 4 也能用）。
 */
import { writeFileSync } from 'node:fs';
import { loadEnvFiles } from "./env.js";
loadEnvFiles();
const arg = (name) => {
    const at = process.argv.indexOf(name);
    return at >= 0 ? process.argv[at + 1] : undefined;
};
const base = process.env.LANGFUSE_BASE_URL?.replace(/\/$/, '');
const pk = process.env.LANGFUSE_PUBLIC_KEY;
const sk = process.env.LANGFUSE_SECRET_KEY;
const key = arg('--key') ?? 'gameId';
const value = arg('--value');
const out = arg('--out');
if (!base || !pk || !sk) {
    console.error('错误：没有找到 LANGFUSE_BASE_URL、LANGFUSE_PUBLIC_KEY、LANGFUSE_SECRET_KEY。设成环境变量，或照 .env.example 写进工具目录下的 .env 或 ~/.context-tracer/langfuse.env。');
    process.exit(1);
}
if (!value || !out) {
    console.error('用法：node src/langfuse-fetch.ts --key gameId --value <值> --out <文件.jsonl>');
    process.exit(1);
}
const headers = { authorization: `Basic ${Buffer.from(`${pk}:${sk}`).toString('base64')}`, 'user-agent': 'curl/8.7.1', accept: '*/*' };
const filter = JSON.stringify([{ type: 'stringObject', column: 'metadata', key, operator: '=', value }]);
const lines = [];
let cursor;
for (;;) {
    const q = new URLSearchParams({ limit: '50', type: 'GENERATION', fields: 'core,basic,io,metadata,model,usage', filter });
    if (cursor)
        q.set('cursor', cursor);
    let data;
    for (let attempt = 0;; attempt++) {
        const res = await fetch(`${base}/api/public/v2/observations?${q}`, { headers });
        if (res.ok) {
            data = await res.json();
            break;
        }
        if (attempt >= 3 || (res.status < 500 && res.status !== 429)) {
            console.error(`错误：Langfuse 返回 ${res.status}。${(await res.text()).slice(0, 200)}`);
            process.exit(1);
        }
        await new Promise(r => setTimeout(r, 3000 * (attempt + 1)));
    }
    for (const o of data.data ?? [])
        lines.push(JSON.stringify(o));
    console.error(`已取 ${lines.length} 条`);
    cursor = data.meta?.cursor;
    if (!cursor || !(data.data ?? []).length)
        break;
}
writeFileSync(out, lines.length ? `${lines.join('\n')}\n` : '');
console.log(`共 ${lines.length} 次模型调用，写到 ${out}`);
