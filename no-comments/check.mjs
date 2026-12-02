#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildPyIndex } from './guards.mjs';
import { excludedBy, findComments, lineIndex, loadConfig } from './lib.mjs';
import { langOf } from './tokenizer.mjs';

const MAX_BYTES = 2_000_000;
const MAX_REPORT = 200;

function git(root, args) {
    return execFileSync('git', ['-c', 'core.quotepath=off', ...args], { cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
}

function readFromRev(root, rev, path) {
    try {
        const size = Number(git(root, ['cat-file', '-s', `${rev}:${path}`]).trim());
        if (size > MAX_BYTES) return null;
        return execFileSync('git', ['show', `${rev}:${path}`], { cwd: root, maxBuffer: 64 * 1024 * 1024 });
    } catch {
        return null;
    }
}

function unquote(raw) {
    const path = raw.replace(/\t.*$/, '');
    if (!path.startsWith('"')) return path;
    const bytes = [];
    const inner = path.slice(1, path.lastIndexOf('"'));
    const SIMPLE = { n: 10, t: 9, r: 13, '"': 34, '\\': 92, a: 7, b: 8, f: 12, v: 11 };
    for (let k = 0; k < inner.length; k++) {
        if (inner[k] !== '\\') {
            bytes.push(...Buffer.from(inner[k]));
            continue;
        }
        const oct = /^[0-7]{3}/.exec(inner.slice(k + 1));
        if (oct) { bytes.push(parseInt(oct[0], 8)); k += 3; }
        else { bytes.push(SIMPLE[inner[k + 1]] ?? inner.charCodeAt(k + 1)); k++; }
    }
    return Buffer.from(bytes).toString('utf8');
}

function headerPath(raw) {
    const path = unquote(raw);
    if (path === '/dev/null') return null;
    return path.startsWith('b/') ? path.slice(2) : path;
}

export function parseAddedLines(diff) {
    const added = new Map();
    const lines = diff.split('\n');
    let file = null;
    for (let k = 0; k < lines.length; k++) {
        const line = lines[k];
        if (line.startsWith('+++ ')) {
            file = headerPath(line.slice(4));
            if (file && !added.has(file)) added.set(file, new Set());
            continue;
        }
        if (!file || !line.startsWith('@@')) continue;
        const m = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
        if (!m) continue;
        let oldLeft = m[1] === undefined ? 1 : Number(m[1]);
        let newLeft = m[3] === undefined ? 1 : Number(m[3]);
        let n = Number(m[2]);
        const set = added.get(file);
        while ((oldLeft > 0 || newLeft > 0) && k + 1 < lines.length) {
            const t = lines[k + 1];
            const ch = t[0];
            if (ch === '+') { set.add(n++); newLeft--; }
            else if (ch === '-') oldLeft--;
            else if (ch === ' ') { n++; oldLeft--; newLeft--; }
            else if (ch !== '\\') break;
            k++;
        }
    }
    return added;
}

export function violationsIn(src, path, lang, cfg, addedLines) {
    const starts = lineIndex(src);
    const total = starts.length;
    const { comments } = findComments(src, lang, cfg, path);
    const out = [];
    for (const c of comments) {
        if (c.allowed) continue;
        let touched = addedLines === null;
        if (!touched) for (let n = c.line; n <= c.endLine; n++) if (addedLines.has(n)) { touched = true; break; }
        if (!touched) continue;
        const text = src.slice(c.start, c.end).replace(/\s+/g, ' ').trim();
        out.push({ path, line: Math.min(c.line, total), kind: c.kind, text: text.length > 90 ? `${text.slice(0, 87)}...` : text });
    }
    return out;
}

function main() {
    const args = process.argv.slice(2);
    const root = git(process.cwd(), ['rev-parse', '--show-toplevel']).trim();
    const flag = (name) => {
        const k = args.indexOf(name);
        return k < 0 ? null : args[k + 1];
    };
    const cfg = flag('--config') ? loadConfig(flag('--config')) : loadConfig();
    const rev = flag('--rev');
    const explicit = [];
    for (let k = 0; k < args.length; k++) {
        if (args[k] === '--base' || args[k] === '--config' || args[k] === '--rev') k++;
        else if (!args[k].startsWith('--')) explicit.push(args[k]);
    }
    if (cfg.expired.length) {
        for (const e of cfg.expired) console.log(`만료된 예외: ${e.path} (${e.pattern ?? e.lines.join('-')}) — ${e.reason} · 만료일 ${e.expires}`);
        console.log(`\n[no-comments] 실패 — 만료된 예외 ${cfg.expired.length}개. config.json 의 exceptions 에서 지우거나(주석을 없앤 경우) 이유를 다시 따져 만료일을 미룬다.`);
        process.exit(1);
    }
    const files = new Map();
    if (explicit.length) {
        for (const f of explicit) files.set(f, null);
    } else {
        let base = flag('--base');
        if (!base) {
            for (const ref of ['origin/main', 'origin/master', 'main', 'master']) {
                try {
                    base = git(root, ['merge-base', rev ?? 'HEAD', ref]).trim();
                    break;
                } catch {
                    base = null;
                }
            }
        }
        if (!base) { console.error('[no-comments] 비교 기준을 찾지 못했다 — --base <ref> 를 준다'); process.exit(2); }
        const diff = git(root, ['diff', '--unified=0', '--no-color', '--no-ext-diff', '--src-prefix=a/', '--dst-prefix=b/', '-M', '--diff-filter=AMR', base, ...(rev ? [rev] : []), '--']);
        for (const [file, set] of parseAddedLines(diff)) files.set(file, set);
        if (!rev) for (const file of git(root, ['ls-files', '--others', '--exclude-standard']).split('\n').filter(Boolean)) files.set(file, null);
    }

    if ([...files.keys()].some((f) => f.endsWith('.py'))) cfg.pyIndex = buildPyIndex(root);
    const violations = [];
    let scanned = 0;
    for (const [path, added] of files) {
        const lang = langOf(path);
        if (!lang || excludedBy(path, cfg)) continue;
        const full = join(root, path);
        let buf = null;
        if (rev) buf = readFromRev(root, rev, path);
        else if (existsSync(full) && statSync(full).isFile() && statSync(full).size <= MAX_BYTES) buf = readFileSync(full);
        if (!buf || buf.includes(0)) continue;
        scanned++;
        violations.push(...violationsIn(buf.toString('utf8'), path, lang, cfg, added));
    }

    const inActions = process.env.GITHUB_ACTIONS === 'true';
    for (const v of violations.slice(0, MAX_REPORT)) {
        console.log(`${v.path}:${v.line}  [${v.kind}]  ${v.text}`);
        if (inActions) console.log(`::error file=${v.path},line=${v.line}::새 주석 — 코드에 주석을 쓰지 않는다`);
    }
    if (violations.length > MAX_REPORT) console.log(`... 그 밖에 ${violations.length - MAX_REPORT}개`);
    if (!violations.length) {
        console.log(`[no-comments] 통과 — 검사한 파일 ${scanned}개, 새 주석 없음`);
        return;
    }
    console.log(`\n[no-comments] 실패 — 새로 추가된 줄에 주석 ${violations.length}개 (파일 ${new Set(violations.map((v) => v.path)).size}개)`);
    console.log('규칙: 코드에 주석을 쓰지 않는다. 설명은 이름·작은 함수·시험·PR 본문·docs 로 옮긴다. 예외는 동작에 필요한 표시뿐이다.');
    console.log('허용 목록·제외 목록: scripts/no-comments/config.json · 예외가 꼭 필요하면 config.json 의 exceptions 에 경로·줄 패턴(또는 줄 범위)·이유·만료일을 적는다(코드오너 리뷰 대상, 만료되면 실패).');
    process.exit(1);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main();
