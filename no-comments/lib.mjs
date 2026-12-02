import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runtimeGuard } from './guards.mjs';
import { scan, signature } from './tokenizer.mjs';

export const HERE = dirname(fileURLToPath(import.meta.url));

export function globToRegExp(glob) {
    let out = '';
    for (let i = 0; i < glob.length; i++) {
        const c = glob[i];
        if (c === '*' && glob[i + 1] === '*') {
            if (glob[i + 2] === '/') { out += '(?:.*/)?'; i += 2; }
            else { out += '.*'; i += 1; }
        } else if (c === '*') out += '[^/]*';
        else if (c === '?') out += '[^/]';
        else out += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
    return new RegExp(`^${out}$`, 'i');
}

function todayString() {
    return process.env.NO_COMMENTS_TODAY ?? new Date().toISOString().slice(0, 10);
}

function compileException(entry, index) {
    const where = `exceptions[${index}]`;
    if (typeof entry.path !== 'string' || !entry.path) throw new Error(`${where}: path(파일 또는 glob)가 없다`);
    if (typeof entry.reason !== 'string' || !entry.reason.trim()) throw new Error(`${where}: reason(이유)이 비었다`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(entry.expires ?? '')) throw new Error(`${where}: expires(YYYY-MM-DD 만료일)가 없다`);
    const hasPattern = typeof entry.pattern === 'string' && entry.pattern.length > 0;
    const hasLines = Array.isArray(entry.lines) && entry.lines.length === 2 && entry.lines.every(Number.isInteger) && entry.lines[0] <= entry.lines[1];
    if (hasPattern === hasLines) throw new Error(`${where}: pattern(줄 패턴) 또는 lines([시작, 끝]) 중 하나만 적는다`);
    return {
        ...entry,
        re: globToRegExp(entry.path),
        pat: hasPattern ? new RegExp(entry.pattern) : null,
        expired: entry.expires < todayString(),
    };
}

export function loadConfig(path = join(HERE, 'config.json')) {
    const raw = JSON.parse(readFileSync(path, 'utf8'));
    const exceptions = (raw.exceptions ?? []).map(compileException);
    return {
        raw,
        exceptions,
        expired: exceptions.filter((e) => e.expired),
        allow: raw.allow.map((rule) => ({
            ...rule,
            re: new RegExp(rule.regex, 's'),
            langs: rule.langs ? new Set(rule.langs) : null,
        })),
        exclude: raw.exclude.map((entry) => ({ glob: entry.glob, re: globToRegExp(entry.glob) })),
    };
}

export function excludedBy(path, cfg) {
    return cfg.exclude.find((entry) => entry.re.test(path)) ?? null;
}

export function lineIndex(src) {
    const starts = [0];
    for (let i = 0; i < src.length; i++) if (src[i] === '\n') starts.push(i + 1);
    return starts;
}

export function lineOf(starts, offset) {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (starts[mid] <= offset) lo = mid;
        else hi = mid - 1;
    }
    return lo + 1;
}

export function allowedBy(comment, src, lang, line, cfg, path) {
    if (comment.kind === 'docstring' && comment.sole) return { id: 'docstring-sole' };
    const text = src.slice(comment.start, comment.end).trim();
    for (const rule of cfg.allow) {
        if (rule.langs && !rule.langs.has(lang)) continue;
        if (rule.maxLine && line > rule.maxLine) continue;
        if (rule.re.test(text)) return rule;
    }
    if (path) {
        const lineStart = src.lastIndexOf('\n', comment.start - 1) + 1;
        const lineText = src.slice(lineStart, src.indexOf('\n', comment.start) < 0 ? src.length : src.indexOf('\n', comment.start)).trim();
        for (const ex of cfg.exceptions) {
            if (ex.expired || !ex.re.test(path)) continue;
            if (ex.pat ? ex.pat.test(lineText) : line >= ex.lines[0] && line <= ex.lines[1]) return { id: 'exception', reason: ex.reason };
        }
    }
    return null;
}

export function findComments(src, lang, cfg, path) {
    const starts = lineIndex(src);
    const { comments, literals } = scan(src, lang);
    const found = comments.map((c) => {
        const line = lineOf(starts, c.start);
        const endLine = lineOf(starts, Math.max(c.start, c.end - 1));
        let allowed = allowedBy(c, src, lang, line, cfg, path);
        if (!allowed && (lang === 'sh' || lang === 'yaml')) {
            const lineStart = starts[line - 1];
            if (src.slice(lineStart, c.start).trim() === '' && line > 1 && /(?:^|[^\\])(?:\\\\)*\\$/.test(src.slice(starts[line - 2], lineStart - 1)) && !/^\s*#/.test(src.slice(starts[line - 2], lineStart - 1))) allowed = { id: 'continuation-guard' };
        }
        return { ...c, line, endLine, allowed };
    });
    const guard = runtimeGuard(src, lang, path, cfg.pyIndex, found);
    if (guard) {
        for (const c of found) {
            if (guard.keepAll) c.keepReason = guard.reason;
            else if (guard.keepKinds.has(c.kind)) {
                c.keepReason = guard.reason;
                c.allowed = c.allowed ?? { id: 'runtime-read', reason: guard.reason };
            }
        }
    }
    if (lang === 'rust') {
        let group = [];
        const flush = () => {
            if (group.some((c) => src.slice(c.start, c.end).includes('```'))) {
                for (const c of group) {
                    c.keepReason = c.keepReason ?? 'Rust 문서 주석 안의 코드 블록(cargo test --doc)';
                    c.allowed = c.allowed ?? { id: 'rust-doctest' };
                }
            }
            group = [];
        };
        for (const c of found) {
            const prev = group.at(-1);
            if (c.kind === 'doc' && (!prev || c.line === prev.endLine + 1)) group.push(c);
            else { flush(); if (c.kind === 'doc') group.push(c); }
        }
        flush();
    }
    return { comments: found, literals, guard };
}

function mergeRanges(ranges) {
    const sorted = ranges.slice().sort((a, b) => a[0] - b[0] || b[1] - a[1]);
    const out = [];
    for (const r of sorted) {
        const last = out.at(-1);
        if (last && r[0] < last[1]) last[1] = Math.max(last[1], r[1]);
        else out.push([...r]);
    }
    return out;
}

export function removableRanges(comments) {
    const targets = comments.filter((c) => !c.allowed && !c.keepReason);
    return mergeRanges(targets.map((c) => c.wrap ?? [c.start, c.end]));
}

const WORD = /[\p{L}\p{N}_$"'`]/u;
const OPER = /[-+*/%<>=!&|^~?:.@#]/;

function needsGap(left, right, lang) {
    const a = left.at(-1);
    const b = right[0];
    if (a === '>' && b === '<') return false;
    return (WORD.test(a) && WORD.test(b)) || (lang !== 'html' && OPER.test(a) && OPER.test(b));
}

function trimEndKeepEscape(text) {
    const t = text.trimEnd();
    if (t.length < text.length && /(?:^|[^\\])(?:\\\\)*\\$/.test(t)) return t + ' ';
    return t;
}

export function stripComments(src, lang, cfg, path) {
    if (src.includes('\r')) return { error: 'CR 줄바꿈 파일' };
    if (src.includes('\u0000')) return { error: 'NUL 문자 포함' };
    const { comments, literals, guard } = findComments(src, lang, cfg, path);
    const ranges = removableRanges(comments);
    if (!ranges.length) return { out: src, ranges, comments, literals, removed: 0, guard };
    let marked = '';
    let at = 0;
    for (const [a, b] of ranges) {
        marked += src.slice(at, a);
        const lineStart = src.lastIndexOf('\n', a - 1) + 1;
        const nextBreak = src.indexOf('\n', b);
        const tail = src.slice(b, nextBreak < 0 ? src.length : nextBreak);
        const body = src.slice(a, b);
        const joinsCode = /[\n\u2028\u2029]/.test(body) && src.slice(lineStart, a).trim() !== '' && tail.trim() !== '';
        marked += joinsCode ? '\u0000\n\u0000' : '\u0000';
        at = b;
    }
    marked += src.slice(at);
    const trailingNewline = marked.endsWith('\n');
    const lines = marked.split('\n');
    if (trailingNewline) lines.pop();
    const processed = lines.map((line) => {
        if (!line.includes('\u0000')) return { text: line, deleted: false };
        const parts = line.split('\u0000');
        let res = parts[0];
        for (const after of parts.slice(1)) {
            if (res.trim() === '') res += after.trimStart();
            else if (after.trim() === '') res = trimEndKeepEscape(res) + after.trimEnd();
            else if (/[([{]$/.test(res)) res += after.trimStart();
            else if (/^\s*[)\]},;.]/.test(after)) res = trimEndKeepEscape(res) + after.trimStart();
            else if (/\s$/.test(res) || /^\s/.test(after)) res = trimEndKeepEscape(res) + ' ' + after.trimStart();
            else res += needsGap(res, after, lang) ? ' ' + after : after;
        }
        return res.trim() === '' ? { text: '', deleted: true } : { text: res, deleted: false };
    });
    const out = [];
    let gap = false;
    for (const line of processed) {
        if (line.deleted) { gap = true; continue; }
        if (gap && line.text.trim() === '' && (out.length === 0 || out.at(-1).trim() === '')) { gap = false; continue; }
        gap = false;
        out.push(line.text);
    }
    if (gap) while (out.length && out.at(-1).trim() === '') out.pop();
    const text = out.length ? out.join('\n') + (trailingNewline ? '\n' : '') : '';
    return { out: text, ranges, comments, literals, removed: ranges.length, guard };
}

export function proveStrip(before, after, lang, cfg, beforeScan, path) {
    const afterScan = findComments(after, lang, cfg, path);
    const left = afterScan.comments.filter((c) => !c.allowed && !c.keepReason);
    if (left.length) return { ok: false, reason: `제거 뒤에도 주석 ${left.length}개가 남음(첫 줄 ${left[0].line})` };
    if (beforeScan.guard) {
        const kept = beforeScan.comments.filter((c) => c.keepReason).map((c) => before.slice(c.start, c.end));
        const keptAfter = afterScan.comments.filter((c) => c.keepReason).map((c) => after.slice(c.start, c.end));
        if (kept.length !== keptAfter.length || kept.some((text, k) => text !== keptAfter[k])) return { ok: false, reason: `런타임에 읽는 주석(${beforeScan.guard.reason})이 바뀌었다` };
    }
    const a = signature(before, beforeScan.ranges, beforeScan.literals, lang);
    const b = signature(after, [], afterScan.literals, lang);
    if (a !== b) {
        let k = 0;
        while (k < a.length && a[k] === b[k]) k++;
        return { ok: false, reason: `주석을 뺀 토큰 열이 다름 — 처음 다른 곳 «${a.slice(Math.max(0, k - 20), k + 30)}» ≠ «${b.slice(Math.max(0, k - 20), k + 30)}»` };
    }
    return { ok: true };
}
