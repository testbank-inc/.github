#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildPyIndex } from './guards.mjs';
import { excludedBy, findComments, loadConfig, proveStrip, stripComments } from './lib.mjs';
import { langOf } from './tokenizer.mjs';

const MAX_BYTES = 2_000_000;

function git(root, args) {
    return execFileSync('git', ['-c', 'core.quotepath=off', ...args], { cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
}

function loadTypescript(root) {
    const candidates = [process.env.NO_COMMENTS_TYPESCRIPT, join(root, 'package.json')].filter(Boolean);
    for (const c of candidates) {
        try {
            return createRequire(c.endsWith('.json') ? c : join(c, 'x.js'))(c.endsWith('.json') ? 'typescript' : c);
        } catch {
            continue;
        }
    }
    return null;
}

function jsxText(raw) {
    const lines = raw.split(/\r\n|\n|\r/);
    const kept = [];
    lines.forEach((line, k) => {
        let t = line.replace(/\t/g, ' ');
        if (k !== 0) t = t.replace(/^ +/, '');
        if (k !== lines.length - 1) t = t.replace(/ +$/, '');
        if (t) kept.push(t);
    });
    return kept.join(' ');
}

function tsKind(ts, path, lang) {
    if (lang === 'tsx') return ts.ScriptKind.TSX;
    if (lang === 'ts') return ts.ScriptKind.TS;
    return /\.jsx$/.test(path) ? ts.ScriptKind.JSX : ts.ScriptKind.JS;
}

export function tsCanonical(ts, text, path, lang) {
    const sf = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, tsKind(ts, path, lang));
    const tokens = [];
    const comments = [];
    let pending = '';
    const flush = () => {
        const t = jsxText(pending);
        if (t) tokens.push(`JSXTEXT:${t}`);
        pending = '';
    };
    const SK = ts.SyntaxKind;
    const seen = new Set();
    const collect = (node) => {
        const ranges = [...(ts.getLeadingCommentRanges(text, node.pos) ?? []), ...(ts.getTrailingCommentRanges(text, node.end) ?? [])];
        for (const r of ranges) {
            if (seen.has(r.pos)) continue;
            seen.add(r.pos);
            comments.push([r.pos, r.end]);
        }
    };
    (function walk(node) {
        if (node.kind >= SK.FirstJSDocNode && node.kind <= SK.LastJSDocNode) return;
        if (node.kind === SK.EndOfFileToken) { collect(node); return; }
        if (node.kind === SK.JsxText) { pending += node.text; return; }
        if (node.kind === SK.JsxExpression && !node.expression) {
            for (const k of node.getChildren(sf)) collect(k);
            return;
        }
        const kids = node.getChildren(sf);
        if (!kids.length) {
            flush();
            tokens.push(`${SK[node.kind]}:${text.slice(node.getStart(sf), node.end)}`);
            collect(node);
            return;
        }
        for (const k of kids) walk(k);
    })(sf);
    flush();
    return { tokens, comments };
}

function pythonProof(before, after, strict) {
    const script = [
        'import ast, json, sys',
        'a, b, STRICT = json.load(sys.stdin)',
        'def strip(t):',
        '    for n in ast.walk(t):',
        '        if not STRICT and isinstance(n, (ast.Module, ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)) and n.body and isinstance(n.body[0], ast.Expr) and isinstance(getattr(n.body[0], "value", None), ast.Constant) and isinstance(n.body[0].value.value, str) and len(n.body) > 1:',
        '            n.body = n.body[1:]',
        '    return ast.dump(t, include_attributes=False)',
        'try:',
        '    print("OK" if strip(ast.parse(a)) == strip(ast.parse(b)) else "DIFF")',
        'except SyntaxError as e:',
        '    print("SYNTAX " + str(e))',
    ].join('\n');
    const r = spawnSync('python3', ['-c', script], { input: JSON.stringify([before, after, Boolean(strict)]), encoding: 'utf8' });
    if (r.status !== 0) return { ok: false, reason: `python3 실행 실패: ${r.stderr.slice(0, 200)}` };
    const out = r.stdout.trim();
    return out === 'OK' ? { ok: true } : { ok: false, reason: `파이썬 AST 불일치(${out})` };
}

function swiftAst(text) {
    const dir = mkdtempSync(join(tmpdir(), 'no-comments-'));
    const file = join(dir, 'a.swift');
    writeFileSync(file, text);
    const r = spawnSync('swiftc', ['-frontend', '-dump-parse', file], { encoding: 'utf8', maxBuffer: 512 * 1024 * 1024 });
    rmSync(dir, { recursive: true, force: true });
    if (r.error || r.status === null || typeof r.stdout !== 'string') return null;
    return `${r.stdout}${r.stderr}`
        .replace(/range=\[[^\]]*\]/g, '')
        .replace(/0x[0-9a-f]+/g, '')
        .split(file).join('F')
        .replace(/F:\d+:\d+/g, 'LOC')
        .replace(/\s+/g, ' ');
}

function independentProof(ts, path, lang, before, after, beforeScan, cfg, opts = {}) {
    if (lang === 'swift' && opts.swiftAst) {
        const a = swiftAst(before);
        const b = swiftAst(after);
        if (a === null || b === null) return { ok: false, reason: 'swiftc 를 실행하지 못해 독립 증명을 할 수 없음' };
        return a === b ? { ok: true, by: 'swiftc-dump-parse' } : { ok: false, reason: 'swiftc -dump-parse AST 불일치' };
    }
    if (ts && ['ts', 'tsx', 'js'].includes(lang)) {
        const a = tsCanonical(ts, before, path, lang);
        const b = tsCanonical(ts, after, path, lang);
        if (a.tokens.length !== b.tokens.length || a.tokens.some((t, k) => t !== b.tokens[k])) {
            const k = a.tokens.findIndex((t, n) => t !== b.tokens[n]);
            return { ok: false, reason: `TypeScript 토큰 열 불일치(${k}번째: ${a.tokens[k]} ≠ ${b.tokens[k]})` };
        }
        const mine = new Set(beforeScan.comments.filter((c) => c.kind !== 'shebang').map((c) => `${c.start}:${c.end}`));
        const theirs = new Set(a.comments.map(([s, e]) => `${s}:${e}`));
        const onlyMine = [...mine].filter((r) => !theirs.has(r));
        const onlyTheirs = [...theirs].filter((r) => !mine.has(r));
        if (onlyMine.length || onlyTheirs.length) return { ok: false, reason: `TypeScript 와 주석 위치가 다름(검사기만 ${onlyMine[0] ?? '-'} · TypeScript 만 ${onlyTheirs[0] ?? '-'})` };
        const afterScan = findComments(after, lang, cfg, path);
        const leftover = b.comments.filter(([s, e]) => !afterScan.comments.some((c) => c.start === s && c.end === e && c.allowed));
        if (leftover.length) return { ok: false, reason: `제거 뒤 TypeScript 가 허용 목록 밖 주석을 봄(${leftover[0][0]})` };
        return { ok: true, by: 'typescript' };
    }
    if (lang === 'py') return { ...pythonProof(before, after, Boolean(beforeScan.guard)), by: 'python-ast' };
    return { ok: true, by: null };
}

function listFiles(root, paths) {
    const tracked = git(root, ['ls-files', '--', ...paths]).split('\n').filter(Boolean);
    return tracked;
}

function topArea(path, depth) {
    const parts = path.split('/');
    return parts.length <= depth ? parts.slice(0, -1).join('/') || '.' : parts.slice(0, depth).join('/');
}

function stripStdin(path) {
    const lang = langOf(path);
    if (!lang) { console.error(`지원하지 않는 확장자: ${path}`); process.exit(2); }
    const cfg = loadConfig();
    if (lang === 'py') cfg.pyIndex = buildPyIndex(git(process.cwd(), ['rev-parse', '--show-toplevel']).trim());
    const before = readFileSync(0, 'utf8');
    if (excludedBy(path, cfg)) { process.stdout.write(before); return; }
    const res = stripComments(before, lang, cfg, path);
    if (res.error) { console.error(res.error); process.exit(3); }
    if (res.removed) {
        const proof = proveStrip(before, res.out, lang, cfg, res, path);
        if (!proof.ok) { console.error(proof.reason); process.exit(3); }
    }
    process.stdout.write(res.out);
}

function main() {
    const args = process.argv.slice(2);
    if (args[0] === '--stdin') return stripStdin(args[1]);
    const write = args.includes('--write');
    const stats = args.includes('--stats');
    const quiet = args.includes('--quiet');
    const swiftAst = args.includes('--swift-ast');
    const listArg = args.indexOf('--list-out');
    const listOut = listArg >= 0 ? resolve(args[listArg + 1]) : null;
    const depthArg = args.indexOf('--depth');
    const depth = depthArg >= 0 ? Number(args[depthArg + 1]) : 2;
    const paths = args.filter((a, k) => !a.startsWith('--') && args[k - 1] !== '--depth' && args[k - 1] !== '--list-out');
    const root = git(process.cwd(), ['rev-parse', '--show-toplevel']).trim();
    const cfg = loadConfig();
    cfg.pyIndex = buildPyIndex(root);
    const ts = loadTypescript(root);
    const rel = paths.map((p) => relative(root, resolve(process.cwd(), p)) || '.');
    const files = listFiles(root, rel.length ? rel : ['.']);
    const byArea = new Map();
    const skipped = [];
    const failed = [];
    const guarded = [];
    const changed = [];
    const byLang = new Map();
    let totalFiles = 0;
    let totalRemoved = 0;
    let totalLinesGone = 0;
    let unsupportedExt = new Map();

    for (const path of files) {
        const lang = langOf(path);
        if (!lang) {
            const ext = path.includes('.') ? path.split('.').pop() : '(none)';
            unsupportedExt.set(ext, (unsupportedExt.get(ext) ?? 0) + 1);
            continue;
        }
        const full = join(root, path);
        if (excludedBy(path, cfg) || !existsSync(full) || !statSync(full).isFile() || statSync(full).size > MAX_BYTES) continue;
        const buf = readFileSync(full);
        if (buf.includes(0)) continue;
        const before = buf.toString('utf8');
        const res = stripComments(before, lang, cfg, path);
        if (res.error) { skipped.push(`${path} — ${res.error}`); continue; }
        if (res.guard && res.comments.some((c) => c.keepReason)) guarded.push(`${path} — ${res.guard.reason}${res.guard.keepAll ? ' (파일 전체 유지)' : ' (문서 주석·docstring 유지, 일반 주석만 제거)'}`);
        if (!res.removed || res.out === before) continue;
        const proof = proveStrip(before, res.out, lang, cfg, res, path);
        if (!proof.ok) { failed.push(`${path} — ${proof.reason}`); continue; }
        const indep = independentProof(ts, path, lang, before, res.out, res, cfg, { swiftAst });
        if (!indep.ok) { failed.push(`${path} — ${indep.reason}`); continue; }
        const beforeLines = before.split('\n');
        const afterLines = res.out.split('\n');
        const gone = Math.max(0, beforeLines.length - afterLines.length);
        totalFiles++;
        totalRemoved += res.removed;
        totalLinesGone += gone;
        const area = topArea(path, depth);
        const a = byArea.get(area) ?? { files: 0, comments: 0, gone: 0 };
        a.files++;
        a.comments += res.removed;
        a.gone += gone;
        byArea.set(area, a);
        const l = byLang.get(lang) ?? { files: 0, comments: 0, gone: 0 };
        l.files++;
        l.comments += res.removed;
        l.gone += gone;
        byLang.set(lang, l);
        changed.push(path);
        if (write) writeFileSync(full, res.out);
    }

    if (stats) {
        console.log('area\tfiles\tcomments\tlines_removed');
        for (const [area, a] of [...byArea].sort((x, y) => y[1].gone - x[1].gone)) console.log(`${area}\t${a.files}\t${a.comments}\t${a.gone}`);
        console.log('\nlang\tfiles\tcomments\tlines_removed');
        for (const [lang, a] of [...byLang].sort((x, y) => y[1].gone - x[1].gone)) console.log(`${lang}\t${a.files}\t${a.comments}\t${a.gone}`);
    }
    console.log(`\n[strip] ${write ? '쓴' : '제거 대상'} 파일 ${totalFiles}개 · 주석 ${totalRemoved}개 · 줄 감소 ${totalLinesGone} · 건너뜀 ${skipped.length} · 런타임 읽기 유지 ${guarded.length} · 증명 실패 ${failed.length} · 독립 증명 ${ts ? 'typescript' : '없음(typescript 미설치)'}`);
    if (!quiet) {
        for (const s of skipped) console.log(`건너뜀: ${s}`);
        for (const g of guarded) console.log(`유지(런타임에 읽음): ${g}`);
        for (const f of failed) console.log(`증명 실패(파일 그대로 둠): ${f}`);
    }
    if (listOut) writeFileSync(listOut, changed.join('\n') + '\n');
    if (stats && unsupportedExt.size) console.log(`확인하지 않는 확장자: ${[...unsupportedExt].sort((x, y) => y[1] - x[1]).slice(0, 15).map(([e, n]) => `${e}(${n})`).join(' ')}`);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main();
