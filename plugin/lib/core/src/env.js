/**
 * 从本机的配置文件加载密钥，免得每次手动 export。已经在环境变量里的不覆盖。
 * 按顺序读（存在才读）：TRACER_ENV_FILE 指向的文件、工具目录下的 .env 和其他 *.env、~/.context-tracer/ 下的 *.env。
 * 文件格式是每行 KEY=VALUE，前面可以带 export，# 开头是注释。这些文件不进版本库。
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
/** 只加载本工具用到的变量，别的行忽略。 */
const ALLOWED = /^(TRACER_|LANGFUSE_)[A-Z0-9_]+$/;
export function parseEnv(text) {
    const out = {};
    for (const raw of text.split('\n')) {
        const line = raw.trim().replace(/^export\s+/, '');
        if (!line || line.startsWith('#'))
            continue;
        const eq = line.indexOf('=');
        if (eq <= 0)
            continue;
        const key = line.slice(0, eq).trim();
        let value = line.slice(eq + 1).trim();
        if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))
            value = value.slice(1, -1);
        if (ALLOWED.test(key))
            out[key] = value;
    }
    return out;
}
/** @returns 实际读到的文件路径，用于提示用户密钥是从哪来的（不含密钥内容）。 */
export function loadEnvFiles() {
    const toolRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
    const home = join(homedir(), '.context-tracer');
    const files = [process.env.TRACER_ENV_FILE, join(toolRoot, '.env')];
    // 工具目录下其他以 .env 结尾的文件，例如团队内部仓库随包带的 langfuse.env。
    for (const f of readdirSync(toolRoot).sort())
        if (f.endsWith('.env') && f !== '.env')
            files.push(join(toolRoot, f));
    if (existsSync(home))
        for (const f of readdirSync(home).sort())
            if (f.endsWith('.env'))
                files.push(join(home, f));
    const used = [];
    for (const file of files) {
        if (!file || !existsSync(file))
            continue;
        let added = false;
        for (const [k, v] of Object.entries(parseEnv(readFileSync(file, 'utf8')))) {
            if (process.env[k] === undefined || process.env[k] === '') {
                process.env[k] = v;
                added = true;
            }
        }
        if (added)
            used.push(file);
    }
    return used;
}
