const BASENAME_LANG = [
    [/^Dockerfile(\..+)?$/, 'dockerfile'],
    [/\.dockerfile$/i, 'dockerfile'],
    [/^\.env(\..+)?$/, 'env'],
    [/\.env(\.[\w.-]+)?$/, 'env'],
    [/^tsconfig([.\w-]*)\.json$/, 'jsonc'],
    [/^jsconfig([.\w-]*)\.json$/, 'jsonc'],
    [/\.jsonc$/, 'jsonc'],
];

const EXT_LANG = {
    ts: 'ts', mts: 'ts', cts: 'ts',
    tsx: 'tsx', js: 'js', jsx: 'js', mjs: 'js', cjs: 'js',
    swift: 'swift',
    kt: 'kotlin', kts: 'kotlin',
    rs: 'rust',
    py: 'py',
    sh: 'sh', bash: 'sh', zsh: 'sh',
    yml: 'yaml', yaml: 'yaml',
    sql: 'sql',
    css: 'css', scss: 'scss', less: 'scss',
    html: 'html', htm: 'html', vue: 'html', xml: 'html', plist: 'html',
    go: 'go',
    toml: 'toml',
    c: 'c', h: 'c', m: 'c', mm: 'c', cc: 'c', cpp: 'c', hpp: 'c', java: 'java', gradle: 'java', prisma: 'java', proto: 'java',
    graphql: 'graphql', gql: 'graphql',
};

export function langOf(path) {
    const base = path.split('/').pop();
    for (const [re, lang] of BASENAME_LANG) if (re.test(base)) return lang;
    const dot = base.lastIndexOf('.');
    if (dot < 0) return null;
    return EXT_LANG[base.slice(dot + 1).toLowerCase()] ?? null;
}

export const SUPPORTED_LANGS = [...new Set([...Object.values(EXT_LANG), ...BASENAME_LANG.map(([, l]) => l)])];

class Ctx {
    constructor(src) {
        this.src = src;
        this.comments = [];
        this.literals = [];
        this.tokens = 0;
    }

    comment(start, end, kind, extra) {
        this.comments.push({ start, end, kind, ...extra });
    }

    literal(start, end) {
        if (end > start) this.literals.push([start, end]);
    }

    absorb(inner, offset) {
        for (const cm of inner.comments) {
            this.comments.push({ ...cm, start: cm.start + offset, end: cm.end + offset, ...(cm.wrap && { wrap: [cm.wrap[0] + offset, cm.wrap[1] + offset] }) });
        }
        for (const [a, b] of inner.literals) this.literals.push([a + offset, b + offset]);
        this.tokens += inner.tokens;
    }
}

const WS = new Set([' ', '\t', '\n', '\r', '\f', '\v']);
const isWs = (c) => WS.has(c);
const isIdStart = (c) => c !== undefined && (/[A-Za-z_$]/.test(c) || c > '\x7f');
const isIdPart = (c) => c !== undefined && (/[\w$]/.test(c) || c > '\x7f');

function lineEnd(src, i) {
    let j = src.indexOf('\n', i);
    if (j < 0) j = src.length;
    if (j > i && src[j - 1] === '\r') j--;
    return j;
}

function nextLineStart(src, i) {
    const j = src.indexOf('\n', i);
    return j < 0 ? src.length : j + 1;
}

function scanJs(ctx, jsx) {
    const { src } = ctx;
    const end = src.length;
    let i = 0;
    let regexOk = true;
    const REGEX_AFTER = new Set(['return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'yield', 'await', 'extends']);

    function skipString(q) {
        const s = i;
        i++;
        while (i < end) {
            const c = src[i];
            if (c === '\\') { i += 2; continue; }
            if (c === q) { i++; break; }
            if (c === '\n') break;
            i++;
        }
        ctx.literal(s, Math.min(i, end));
    }

    function skipTemplate() {
        let s = i;
        i++;
        while (i < end) {
            const c = src[i];
            if (c === '\\') { i += 2; continue; }
            if (c === '`') { i++; ctx.literal(s, i); return; }
            if (c === '$' && src[i + 1] === '{') {
                i += 2;
                ctx.literal(s, i);
                code(true);
                s = i;
                if (src[i] === '}') i++;
                continue;
            }
            i++;
        }
        ctx.literal(s, Math.min(i, end));
    }

    function skipRegex() {
        const s = i;
        i++;
        let inClass = false;
        while (i < end) {
            const c = src[i];
            if (c === '\\') { i += 2; continue; }
            if (c === '\n') break;
            if (inClass) { if (c === ']') inClass = false; }
            else if (c === '[') inClass = true;
            else if (c === '/') {
                i++;
                while (i < end && /[a-z]/i.test(src[i])) i++;
                ctx.literal(s, i);
                return true;
            }
            i++;
        }
        i = s + 1;
        return false;
    }

    function readComment() {
        const s = i;
        if (src[i + 1] === '/') {
            i = lineEnd(src, i);
            ctx.comment(s, i, src[s + 2] === '/' ? 'doc' : 'line');
        } else {
            const e = src.indexOf('*/', i + 2);
            i = e < 0 ? end : e + 2;
            ctx.comment(s, i, src[s + 2] === '*' && src[s + 3] !== '/' ? 'doc' : 'block');
        }
    }

    function skipJsxSpace() {
        while (i < end) {
            const c = src[i];
            if (isWs(c)) i++;
            else if (c === '/' && (src[i + 1] === '/' || src[i + 1] === '*')) readComment();
            else break;
        }
    }

    function jsxElement() {
        const save = { i, c: ctx.comments.length, l: ctx.literals.length, t: ctx.tokens, r: regexOk };
        const ok = jsxTag();
        if (!ok) {
            regexOk = save.r;
            i = save.i;
            ctx.comments.length = save.c;
            ctx.literals.length = save.l;
            ctx.tokens = save.t;
        }
        return ok;
    }

    function jsxBraced() {
        i++;
        code(true);
        if (src[i] !== '}') return false;
        i++;
        return true;
    }

    function jsxTag() {
        i++;
        if (src[i] === '>') { i++; return jsxChildren(); }
        while (i < end && /[\w$.:-]/.test(src[i])) i++;
        for (;;) {
            skipJsxSpace();
            if (i >= end) return false;
            const c = src[i];
            if (c === '/') {
                if (src[i + 1] === '>') { i += 2; return true; }
                return false;
            }
            if (c === '>') { i++; return jsxChildren(); }
            if (c === '<') {
                let d = 0;
                while (i < end) {
                    if (src[i] === '<') d++;
                    else if (src[i] === '>') { d--; if (d === 0) { i++; break; } }
                    i++;
                }
                continue;
            }
            if (c === '{') {
                if (!jsxBraced()) return false;
                continue;
            }
            if (!/[A-Za-z_$]/.test(c)) return false;
            while (i < end && /[\w$:.-]/.test(src[i])) i++;
            skipJsxSpace();
            if (src[i] !== '=') continue;
            i++;
            skipJsxSpace();
            const q = src[i];
            if (q === '"' || q === "'") {
                const s = i;
                i++;
                while (i < end && src[i] !== q) i++;
                if (i >= end) return false;
                i++;
                ctx.literal(s, i);
            } else if (q === '{') {
                if (!jsxBraced()) return false;
            } else if (q === '<') {
                if (!jsxTag()) return false;
            } else return false;
        }
    }

    function jsxChildren() {
        while (i < end) {
            const c = src[i];
            if (c === '<') {
                if (src[i + 1] === '/') {
                    const e = src.indexOf('>', i);
                    if (e < 0) return false;
                    i = e + 1;
                    return true;
                }
                if (!/[A-Za-z>_$]/.test(src[i + 1] ?? '')) { i++; continue; }
                if (!jsxTag()) return false;
                continue;
            }
            if (c === '{') {
                const s = i;
                const t0 = ctx.tokens;
                const c0 = ctx.comments.length;
                if (!jsxBraced()) return false;
                if (ctx.tokens === t0 && ctx.comments.length > c0) {
                    for (let k = c0; k < ctx.comments.length; k++) ctx.comments[k].wrap = [s, i];
                }
                continue;
            }
            i++;
        }
        return false;
    }

    function code(stopAtBrace) {
        let depth = 0;
        let prevDot = false;
        const parens = [];
        let lastWord = '';
        if (stopAtBrace) regexOk = true;
        while (i < end) {
            const c = src[i];
            if (isWs(c)) { i++; continue; }
            if (c === '/' && (src[i + 1] === '/' || src[i + 1] === '*')) { readComment(); continue; }
            if (c === '#' && i === 0 && src[1] === '!') {
                const e = lineEnd(src, 0);
                ctx.comment(0, e, 'shebang');
                i = e;
                continue;
            }
            const wasDot = prevDot;
            prevDot = false;
            if (c === '}' && depth === 0 && stopAtBrace) return;
            ctx.tokens++;
            if (c !== '(' && c !== ')') lastWord = isIdStart(c) ? lastWord : '';
            if (c === '/') {
                if (regexOk && skipRegex()) { regexOk = false; continue; }
                i++;
                regexOk = true;
            } else if (c === '(') {
                parens.push(['if', 'while', 'for', 'with'].includes(lastWord));
                lastWord = '';
                i++;
                regexOk = true;
            } else if (c === ')') {
                regexOk = parens.pop() ?? false;
                i++;
            } else if ((c === '+' || c === '-') && src[i + 1] === c && !regexOk && !/\n[ \t]*$/.test(src.slice(Math.max(0, i - 80), i))) {
                i += 2;
                regexOk = false;
            } else if (c === '"' || c === "'") {
                skipString(c);
                regexOk = false;
            } else if (c === '`') {
                skipTemplate();
                regexOk = false;
            } else if (c === '{') {
                depth++;
                i++;
                regexOk = true;
            } else if (c === '}') {
                depth--;
                i++;
                regexOk = false;
            } else if (c === '<' && jsx && regexOk && /[A-Za-z>_$]/.test(src[i + 1] ?? '') && jsxElement()) {
                regexOk = false;
            } else if (isIdStart(c) || c === '\\') {
                const s = i;
                i++;
                while (i < end && isIdPart(src[i])) i++;
                const word = src.slice(s, i);
                lastWord = wasDot ? '' : word;
                regexOk = !wasDot && REGEX_AFTER.has(word);
            } else if (c >= '0' && c <= '9') {
                i++;
                while (i < end && (isIdPart(src[i]) || (src[i] === '.' && src[i + 1] >= '0' && src[i + 1] <= '9'))) i++;
                regexOk = false;
            } else {
                i++;
                regexOk = c !== ']';
                if (c === '.') prevDot = true;
            }
        }
    }

    code(false);
}

function scanSwift(ctx) {
    const { src } = ctx;
    const end = src.length;
    let i = 0;

    function block() {
        const s = i;
        let depth = 1;
        i += 2;
        while (i < end && depth > 0) {
            if (src.startsWith('/*', i)) { depth++; i += 2; }
            else if (src.startsWith('*/', i)) { depth--; i += 2; }
            else i++;
        }
        ctx.comment(s, i, src[s + 2] === '*' && src[s + 3] !== '/' ? 'doc' : 'block');
    }

    function str() {
        const s = i;
        let hashes = 0;
        while (src[i] === '#') { hashes++; i++; }
        const triple = src.startsWith('"""', i);
        i += triple ? 3 : 1;
        const pad = '#'.repeat(hashes);
        const close = (triple ? '"""' : '"') + pad;
        const esc = '\\' + pad;
        let seg = s;
        while (i < end) {
            if (src.startsWith(esc + '(', i)) {
                i += esc.length + 1;
                ctx.literal(seg, i);
                code(true);
                seg = i;
                continue;
            }
            if (src.startsWith(esc, i)) { i += esc.length + 1; continue; }
            if (src.startsWith(close, i)) { i += close.length; break; }
            if (!triple && src[i] === '\n') break;
            i++;
        }
        ctx.literal(seg, Math.min(i, end));
    }

    function code(stopParen) {
        let depth = 0;
        while (i < end) {
            const c = src[i];
            if (isWs(c)) { i++; continue; }
            if (c === '/' && src[i + 1] === '/') {
                const s = i;
                i = lineEnd(src, i);
                ctx.comment(s, i, src[s + 2] === '/' ? 'doc' : 'line');
                continue;
            }
            if (c === '/' && src[i + 1] === '*') { block(); continue; }
            if (c === ')' && depth === 0 && stopParen) { i++; return; }
            ctx.tokens++;
            if (c === '"') str();
            else if (c === '#' && src[i + 1] === '/') {
                const s = i;
                const e = src.indexOf('/#', i + 2);
                i = e < 0 ? end : e + 2;
                ctx.literal(s, i);
            } else if (c === '#' && /^#+"/.test(src.slice(i, i + 40))) str();
            else if (c === '`') {
                const s = i;
                i++;
                while (i < end && src[i] !== '`' && src[i] !== '\n') i++;
                i++;
                ctx.literal(s, i);
            } else if (c === '(') { depth++; i++; }
            else if (c === ')') { depth--; i++; }
            else i++;
        }
    }

    code(false);
}

function scanKotlin(ctx) {
    const { src } = ctx;
    const end = src.length;
    let i = 0;

    function block() {
        const s = i;
        let depth = 1;
        i += 2;
        while (i < end && depth > 0) {
            if (src.startsWith('/*', i)) { depth++; i += 2; }
            else if (src.startsWith('*/', i)) { depth--; i += 2; }
            else i++;
        }
        ctx.comment(s, i, src[s + 2] === '*' && src[s + 3] !== '/' ? 'doc' : 'block');
    }

    function str(dollars = 1) {
        let s = i;
        const triple = src.startsWith('"""', i);
        i += triple ? 3 : 1;
        const open = '$'.repeat(dollars) + '{';
        while (i < end) {
            const c = src[i];
            if (!triple && c === '\\') { i += 2; continue; }
            if (c === '$' && src.startsWith(open, i)) {
                i += open.length;
                ctx.literal(s, i);
                code(true);
                s = i;
                if (src[i] === '}') i++;
                continue;
            }
            if (triple && src.startsWith('"""', i)) {
                i += 3;
                while (src[i] === '"') i++;
                break;
            }
            if (!triple && c === '"') { i++; break; }
            if (!triple && c === '\n') break;
            i++;
        }
        ctx.literal(s, Math.min(i, end));
    }

    function code(stopBrace) {
        let depth = 0;
        while (i < end) {
            const c = src[i];
            if (isWs(c)) { i++; continue; }
            if (c === '/' && src[i + 1] === '/') {
                const s = i;
                i = lineEnd(src, i);
                ctx.comment(s, i, src[s + 2] === '/' ? 'doc' : 'line');
                continue;
            }
            if (c === '/' && src[i + 1] === '*') { block(); continue; }
            if (c === '}' && depth === 0 && stopBrace) return;
            ctx.tokens++;
            if (c === '"') str();
            else if (c === '$' && /^\$+"/.test(src.slice(i, i + 12))) {
                let k = 0;
                while (src[i] === '$') { k++; i++; }
                str(k);
            } else if (c === "'") {
                const s = i;
                i++;
                while (i < end && src[i] !== "'" && src[i] !== '\n') i += src[i] === '\\' ? 2 : 1;
                i++;
                ctx.literal(s, Math.min(i, end));
            } else if (c === '`') {
                const s = i;
                i++;
                while (i < end && src[i] !== '`' && src[i] !== '\n') i++;
                i++;
                ctx.literal(s, Math.min(i, end));
            } else if (c === '{') { depth++; i++; }
            else if (c === '}') { depth--; i++; }
            else i++;
        }
    }

    code(false);
}

function scanRust(ctx) {
    const { src } = ctx;
    const end = src.length;
    let i = 0;

    function block() {
        const s = i;
        let depth = 1;
        i += 2;
        while (i < end && depth > 0) {
            if (src.startsWith('/*', i)) { depth++; i += 2; }
            else if (src.startsWith('*/', i)) { depth--; i += 2; }
            else i++;
        }
        const doc = (src[s + 2] === '*' && src[s + 3] !== '*' && src[s + 3] !== '/') || src[s + 2] === '!';
        ctx.comment(s, i, doc ? 'doc' : 'block');
    }

    function str(s = i) {
        i = src.indexOf('"', s) + 1;
        while (i < end) {
            const c = src[i];
            if (c === '\\') { i += 2; continue; }
            if (c === '"') { i++; break; }
            i++;
        }
        ctx.literal(s, Math.min(i, end));
    }

    function rawStr(s) {
        let hashes = 0;
        while (src[i] === '#') { hashes++; i++; }
        if (src[i] !== '"') return;
        i++;
        const close = '"' + '#'.repeat(hashes);
        const e = src.indexOf(close, i);
        i = e < 0 ? end : e + close.length;
        ctx.literal(s, i);
    }

    function quote() {
        const s = i;
        if (src[i + 1] === '\\') {
            i += 2;
            while (i < end && src[i] !== "'" && src[i] !== '\n') i++;
            i++;
            ctx.literal(s, Math.min(i, end));
            return;
        }
        const cp = src.codePointAt(i + 1);
        const len = cp > 0xffff ? 2 : 1;
        if (src[i + 1 + len] === "'") {
            i += 2 + len;
            ctx.literal(s, i);
            return;
        }
        i++;
        while (i < end && isIdPart(src[i])) i++;
    }

    while (i < end) {
        const c = src[i];
        if (isWs(c)) { i++; continue; }
        if (c === '/' && src[i + 1] === '/') {
            const s = i;
            i = lineEnd(src, i);
            const doc = (src[s + 2] === '/' && src[s + 3] !== '/') || src[s + 2] === '!';
            ctx.comment(s, i, doc ? 'doc' : 'line');
            continue;
        }
        if (c === '/' && src[i + 1] === '*') { block(); continue; }
        ctx.tokens++;
        if (c === '"') str();
        else if (c === "'") quote();
        else if (isIdStart(c)) {
            const s = i;
            i++;
            while (i < end && isIdPart(src[i])) i++;
            const w = src.slice(s, i);
            if (['r', 'br', 'cr'].includes(w) && (src[i] === '"' || src[i] === '#')) rawStr(s);
            else if (['b', 'c'].includes(w) && src[i] === '"') str(s);
            else if (w === 'b' && src[i] === "'") quote();
        } else i++;
    }
}

function scanCLike(ctx, { goRaw = false, tripleQuote = false, continuation = false } = {}) {
    const { src } = ctx;
    const end = src.length;
    let i = 0;
    while (i < end) {
        const c = src[i];
        if (isWs(c)) { i++; continue; }
        if (c === '/' && src[i + 1] === '/') {
            const s = i;
            i = lineEnd(src, i);
            while (continuation && src[i - 1] === '\\' && i < end) i = lineEnd(src, i + 1 + (src[i] === '\r' ? 1 : 0));
            ctx.comment(s, i, src[s + 2] === '/' && src[s + 3] !== '/' ? 'doc' : 'line');
            continue;
        }
        if (c === '/' && src[i + 1] === '*') {
            const s = i;
            const e = src.indexOf('*/', i + 2);
            i = e < 0 ? end : e + 2;
            ctx.comment(s, i, src[s + 2] === '*' && src[s + 3] !== '/' ? 'doc' : 'block');
            continue;
        }
        if (c === '#' && i === 0 && src[1] === '!') {
            const e = lineEnd(src, 0);
            ctx.comment(0, e, 'shebang');
            i = e;
            continue;
        }
        ctx.tokens++;
        if (c === '"' || c === "'") {
            const s = i;
            if (tripleQuote && src.startsWith(c.repeat(3), i)) {
                const e = src.indexOf(c.repeat(3), i + 3);
                i = e < 0 ? end : e + 3;
            } else {
                i++;
                while (i < end) {
                    const d = src[i];
                    if (d === '\\') { i += 2; continue; }
                    if (d === c) { i++; break; }
                    if (d === '\n') break;
                    i++;
                }
            }
            ctx.literal(s, Math.min(i, end));
        } else if (c === '`' && goRaw) {
            const s = i;
            const e = src.indexOf('`', i + 1);
            i = e < 0 ? end : e + 1;
            ctx.literal(s, i);
        } else i++;
    }
}

function scanPython(ctx) {
    const { src } = ctx;
    const end = src.length;
    let i = 0;
    let depth = 0;
    let lineTokens = 0;
    let cur = null;
    let prev = null;
    let atLineStart = true;
    let lineIndent = 0;
    const PREFIX = /^(?:[rRbBuU]|[fF][rR]?|[rR][fF]?|[bB][rR]|[rR][bB])$/;

    function skipQuoted(q, triple) {
        while (i < end) {
            const c = src[i];
            if (c === '\\') { i += 2; continue; }
            if (triple ? src.startsWith(q.repeat(3), i) : c === q) { i += triple ? 3 : 1; return; }
            if (!triple && c === '\n') return;
            i++;
        }
    }

    function skipFString(s, q, triple) {
        let seg = s;
        while (i < end) {
            const c = src[i];
            if (c === '\\') { i += 2; continue; }
            if (c === '{') {
                if (src[i + 1] === '{') { i += 2; continue; }
                i++;
                ctx.literal(seg, i);
                let d = 1;
                while (i < end && d > 0) {
                    const e = src[i];
                    if (e === '{') { d++; i++; }
                    else if (e === '}') { d--; i++; }
                    else if (e === '"' || e === "'") {
                        const t = src.startsWith(e.repeat(3), i);
                        const s2 = i;
                        i += t ? 3 : 1;
                        skipQuoted(e, t);
                        ctx.literal(s2, Math.min(i, end));
                    } else if (e === '\n' && !triple) break;
                    else i++;
                }
                seg = i - 1;
                continue;
            }
            if (triple ? src.startsWith(q.repeat(3), i) : c === q) { i += triple ? 3 : 1; break; }
            if (!triple && c === '\n') break;
            i++;
        }
        ctx.literal(seg, Math.min(i, end));
    }

    function maybeDocstring(s, e) {
        const defLike = prev && prev.colon && ['def', 'class', 'async'].includes(prev.first);
        if (!defLike && prev) return;
        let j = e;
        while (j < end && (src[j] === ' ' || src[j] === '\t')) j++;
        if (j < end && src[j] !== '\n' && src[j] !== '\r' && src[j] !== '#') return;
        let sole = true;
        let k = nextLineStart(src, j);
        while (k < end) {
            const nl = lineEnd(src, k);
            const t = src.slice(k, nl);
            if (t.trim() === '' || t.trim().startsWith('#')) { k = nextLineStart(src, nl); continue; }
            const ind = t.length - t.trimStart().length;
            sole = defLike ? ind <= prev.indent : false;
            break;
        }
        ctx.comment(s, e, 'docstring', { sole });
    }

    function stringAt(s, prefix) {
        const q = src[i];
        const triple = src.startsWith(q.repeat(3), i);
        const startsLine = lineTokens === 0 && depth === 0;
        i += triple ? 3 : 1;
        if (/[fF]/.test(prefix)) skipFString(s, q, triple);
        else {
            skipQuoted(q, triple);
            ctx.literal(s, Math.min(i, end));
        }
        if (startsLine && !/[fFbB]/.test(prefix)) maybeDocstring(s, i);
    }

    function note(first, colon) {
        if (!cur) cur = { first, colon: false, indent: lineIndent };
        cur.colon = colon;
        lineTokens++;
        atLineStart = false;
    }

    while (i < end) {
        const c = src[i];
        if (c === '\n') {
            if (depth === 0 && lineTokens > 0) {
                prev = cur;
                cur = null;
                lineTokens = 0;
            }
            if (depth === 0) { atLineStart = true; lineIndent = 0; }
            i++;
            continue;
        }
        if (c === ' ' || c === '\t' || c === '\r' || c === '\f') {
            if (atLineStart && depth === 0) lineIndent++;
            i++;
            continue;
        }
        if (c === '\\' && (src[i + 1] === '\n' || (src[i + 1] === '\r' && src[i + 2] === '\n'))) {
            i += src[i + 1] === '\r' ? 3 : 2;
            continue;
        }
        if (c === '#') {
            const s = i;
            i = lineEnd(src, i);
            ctx.comment(s, i, s === 0 && src[1] === '!' ? 'shebang' : 'line');
            continue;
        }
        ctx.tokens++;
        if (c === '"' || c === "'") {
            const s = i;
            stringAt(s, '');
            note('str', false);
        } else if (isIdStart(c)) {
            const s = i;
            i++;
            while (i < end && isIdPart(src[i])) i++;
            const w = src.slice(s, i);
            if ((src[i] === '"' || src[i] === "'") && PREFIX.test(w)) {
                stringAt(s, w);
                note('str', false);
            } else note(w, false);
        } else {
            if ('([{'.includes(c)) depth++;
            else if (')]}'.includes(c)) depth = Math.max(0, depth - 1);
            note(c, c === ':' && depth === 0);
            i++;
        }
    }
}

function scanShell(ctx, start = 0, stop = ctx.src.length) {
    const { src } = ctx;
    const end = stop;
    let i = start;

    function single() {
        const s = i;
        const e = src.indexOf("'", i + 1);
        i = e < 0 || e >= end ? end : e + 1;
        ctx.literal(s, i);
    }

    function ansi() {
        const s = i;
        i += 2;
        while (i < end && src[i] !== "'") i += src[i] === '\\' ? 2 : 1;
        i++;
        ctx.literal(s, Math.min(i, end));
    }

    function braceParam() {
        const s = i;
        i += 2;
        let d = 1;
        while (i < end && d > 0) {
            const c = src[i];
            if (c === '\\') { i += 2; continue; }
            if (c === '{') d++;
            else if (c === '}') d--;
            else if (c === "'") { single(); continue; }
            else if (c === '"') { double(); continue; }
            else if (c === '$' && src[i + 1] === '(' && src[i + 2] !== '(') { i += 2; code(')'); continue; }
            i++;
        }
        ctx.literal(s, Math.min(i, end));
    }

    function arithmetic() {
        const s = i;
        let d = 0;
        i++;
        while (i < end) {
            if (src[i] === '(') d++;
            else if (src[i] === ')') { d--; if (d === 0) { i++; break; } }
            i++;
        }
        ctx.literal(s, Math.min(i, end));
    }

    function double() {
        let seg = i;
        i++;
        while (i < end) {
            const c = src[i];
            if (c === '\\') { i += 2; continue; }
            if (c === '"') { i++; break; }
            if (c === '$' && src[i + 1] === '(' && src[i + 2] !== '(') {
                ctx.literal(seg, i + 2);
                i += 2;
                code(')');
                seg = i;
                continue;
            }
            if (c === '$' && src[i + 1] === '(') {
                i++;
                arithmetic();
                continue;
            }
            if (c === '$' && src[i + 1] === '{') { braceParam(); continue; }
            if (c === '`') {
                ctx.literal(seg, i + 1);
                i++;
                code('`');
                seg = i;
                continue;
            }
            i++;
        }
        ctx.literal(seg, Math.min(i, end));
    }

    function heredocBody(h) {
        const s = i;
        while (i < end) {
            const e = lineEnd(src, i);
            let text = src.slice(i, e);
            if (h.strip) text = text.replace(/^\t+/, '');
            i = Math.min(nextLineStart(src, e), end);
            if (text === h.delim) break;
        }
        ctx.literal(s, i);
    }

    function code(closer) {
        let atWord = true;
        let depth = 0;
        let arith = 0;
        const pending = [];
        while (i < end) {
            const c = src[i];
            if (c === '\n') {
                i++;
                for (const h of pending.splice(0)) heredocBody(h);
                atWord = true;
                continue;
            }
            if (c === ' ' || c === '\t' || c === '\r') { i++; atWord = true; continue; }
            if (c === '#' && atWord) {
                const s = i;
                i = Math.min(lineEnd(src, i), end);
                ctx.comment(s, i, s === 0 && src[1] === '!' ? 'shebang' : 'line');
                continue;
            }
            ctx.tokens++;
            const wasWord = atWord;
            atWord = false;
            if (c === '\\') {
                if (src[i + 1] === '\n') atWord = wasWord;
                i += 2;
            } else if (c === "'") single();
            else if (c === '"') double();
            else if (c === '`') {
                i++;
                if (closer === '`') return;
                code('`');
            } else if (c === '$') {
                const n = src[i + 1];
                if (n === '(') {
                    if (src[i + 2] === '(') { i++; arithmetic(); } else { i += 2; code(')'); }
                } else if (n === '{') braceParam();
                else if (n === "'") ansi();
                else if (n === '"') { i++; double(); }
                else if (/[#$?!@*\-\w]/.test(n ?? '')) i += 2;
                else i++;
            } else if (c === '<' && src[i + 1] === '<') {
                if (src[i + 2] === '<') i += 3;
                else if (arith > 0) i += 2;
                else {
                    i += 2;
                    let strip = false;
                    if (src[i] === '-') { strip = true; i++; }
                    while (src[i] === ' ' || src[i] === '\t') i++;
                    let delim = '';
                    let found = false;
                    while (i < end && !/[\s;|&<>()]/.test(src[i])) {
                        const q = src[i];
                        if (q === "'" || q === '"') {
                            const e = src.indexOf(q, i + 1);
                            if (e < 0) break;
                            delim += src.slice(i + 1, e);
                            i = e + 1;
                        } else if (q === '\\') {
                            delim += src[i + 1] ?? '';
                            i += 2;
                        } else {
                            delim += q;
                            i++;
                        }
                        found = true;
                    }
                    if (found) pending.push({ delim, strip });
                }
            } else if (c === '(' && src[i + 1] === '(') { arith++; i += 2; atWord = true; }
            else if (c === '(') { depth++; i++; atWord = true; }
            else if (c === ')' && src[i + 1] === ')' && arith > 0) { arith--; i += 2; }
            else if (c === ')') {
                i++;
                if (closer === ')' && depth === 0) return;
                depth--;
            } else if (c === ';' || c === '|' || c === '&' || c === '{' || c === '}') { i++; atWord = true; }
            else i++;
        }
    }

    code(null);
}

function scanYaml(ctx) {
    const { src } = ctx;
    const end = src.length;
    let i = 0;
    const HEADER = /^(?:[&!]\S*\s+)*[|>][+\-0-9]*[ \t]*(#.*)?$/;
    const workflowLike = /^\s*(?:jobs|steps|runs):/m.test(src);
    const defaultsOtherShell = /^\s*defaults:/m.test(src) && /^\s*shell:\s*['"]?(?:pwsh|powershell|cmd|python3?|node|ruby|perl)\b/m.test(src);
    const OTHER_SHELL = /^\s*(?:-\s+)?shell:\s*['"]?(?:pwsh|powershell|cmd|python3?|node|ruby|perl)\b/m;

    function quoted(s, q) {
        let k = s + 1;
        while (k < end) {
            const c = src[k];
            if (q === '"' && c === '\\') { k += 2; continue; }
            if (c === q) {
                if (q === "'" && src[k + 1] === "'") { k += 2; continue; }
                k++;
                break;
            }
            k++;
        }
        ctx.literal(s, Math.min(k, end));
        return Math.min(k, end);
    }

    function stepUsesOtherShell(ls, last, keyCol, lineText) {
        let a = ls;
        if (!/^\s*-/.test(lineText)) {
            let q = ls;
            while (q > 1) {
                const pls = src.lastIndexOf('\n', q - 2) + 1;
                const t = src.slice(pls, q - 1);
                if (t.trim() !== '' && !t.trimStart().startsWith('#') && t.length - t.trimStart().length < keyCol) { a = pls; break; }
                q = pls;
            }
        }
        let b = last;
        while (b < end) {
            const e = lineEnd(src, b);
            const t = src.slice(b, e);
            if (t.trim() !== '' && !t.trimStart().startsWith('#') && t.length - t.trimStart().length < keyCol) break;
            b = nextLineStart(src, e);
        }
        return OTHER_SHELL.test(src.slice(a, b));
    }

    while (i < end) {
        const ls = i;
        let le = lineEnd(src, ls);
        let j = ls;
        while (j < le && src[j] === ' ') j++;
        if (j >= le) { i = nextLineStart(src, le); continue; }
        if (src[j] === '#') {
            ctx.comment(j, le, 'line');
            i = nextLineStart(src, le);
            continue;
        }
        let keyCol = j - ls;
        let dashCol = -1;
        {
            let k = j;
            while (src[k] === '-' && (src[k + 1] === ' ' || k + 1 === le)) {
                dashCol = k - ls;
                k++;
                while (k < le && src[k] === ' ') k++;
            }
            keyCol = k - ls;
        }
        let prevSig = '';
        let header = false;
        let headerChar = '';
        while (j < le) {
            const c = src[j];
            if (c === ' ' || c === '\t') { j++; continue; }
            if (c === '#' && (src[j - 1] === ' ' || src[j - 1] === '\t')) {
                ctx.comment(j, le, 'line');
                j = le;
                break;
            }
            const atScalarStart = prevSig === '' || '-:,[{?'.includes(prevSig);
            if ((c === '"' || c === "'") && atScalarStart) {
                j = quoted(j, c);
                if (j > le) le = lineEnd(src, j);
                prevSig = c;
                continue;
            }
            if ((c === '|' || c === '>') && (prevSig === '' || prevSig === '-' || prevSig === ':') && HEADER.test(src.slice(j, le))) {
                headerChar = c;
                const m = /[ \t]#.*$/.exec(src.slice(j, le));
                if (m) ctx.comment(j + m.index + 1, le, 'line');
                header = true;
                break;
            }
            if ((c === '&' || c === '!') && atScalarStart) {
                while (j < le && src[j] !== ' ' && src[j] !== '\t') j++;
                continue;
            }
            ctx.tokens++;
            const after = src[j + 1];
            const spaceNext = after === undefined || after === ' ' || after === '\t' || j + 1 >= le;
            if (c === '-') prevSig = spaceNext && (prevSig === '' || prevSig === '-') ? '-' : 'x';
            else if (c === ':') prevSig = spaceNext ? ':' : 'x';
            else prevSig = c;
            j++;
        }
        const next = nextLineStart(src, le);
        if (!header) { i = next; continue; }
        const lineText = src.slice(ls, le);
        const parent = prevSig === '-' ? dashCol : keyCol;
        const bodyStart = next;
        let p = next;
        let last = next;
        let blockIndent = /^[^#]*[|>][+\-]?\d|^[^#]*[|>]\d/.test(src.slice(ls, le)) ? 0 : -1;
        while (p < end) {
            const e = lineEnd(src, p);
            const t = src.slice(p, e);
            if (t.trim() === '') { p = nextLineStart(src, e); continue; }
            let ind = 0;
            while (t[ind] === ' ') ind++;
            if (ind <= parent) break;
            if (blockIndent < 0) blockIndent = ind;
            else if (ind < blockIndent) break;
            p = nextLineStart(src, e);
            last = p;
        }
        if (workflowLike && !defaultsOtherShell && headerChar === '|' && /^[ -]*run\s*:/.test(lineText) && !stepUsesOtherShell(ls, last, keyCol, lineText)) {
            const inner = new Ctx(src);
            scanShell(inner, bodyStart, last);
            ctx.absorb(inner, 0);
        } else ctx.literal(bodyStart, last);
        i = last;
    }
}

function scanSql(ctx) {
    const { src } = ctx;
    const end = src.length;
    let i = 0;
    while (i < end) {
        const c = src[i];
        if (isWs(c)) { i++; continue; }
        if (c === '-' && src[i + 1] === '-') {
            const s = i;
            i = lineEnd(src, i);
            ctx.comment(s, i, 'line');
            continue;
        }
        if (c === '/' && src[i + 1] === '*') {
            const s = i;
            let depth = 1;
            i += 2;
            while (i < end && depth > 0) {
                if (src.startsWith('/*', i)) { depth++; i += 2; }
                else if (src.startsWith('*/', i)) { depth--; i += 2; }
                else i++;
            }
            ctx.comment(s, i, 'block');
            continue;
        }
        ctx.tokens++;
        if (c === "'" || c === '"' || c === '`') {
            const s = i;
            i++;
            while (i < end) {
                if (src[i] === '\\' && c !== '"') { i += 2; continue; }
                if (src[i] === c) {
                    if (src[i + 1] === c) { i += 2; continue; }
                    i++;
                    break;
                }
                i++;
            }
            ctx.literal(s, Math.min(i, end));
        } else if (c === '$') {
            const m = /^\$([A-Za-z_]\w*)?\$/.exec(src.slice(i, i + 80));
            if (m) {
                const e = src.indexOf(m[0], i + m[0].length);
                const s = i;
                i = e < 0 ? end : e + m[0].length;
                ctx.literal(s, i);
            } else i++;
        } else i++;
    }
}

function scanCss(ctx, lineComments) {
    const { src } = ctx;
    const end = src.length;
    let i = 0;
    while (i < end) {
        const c = src[i];
        if (isWs(c)) { i++; continue; }
        if (c === '/' && src[i + 1] === '*') {
            const s = i;
            const e = src.indexOf('*/', i + 2);
            i = e < 0 ? end : e + 2;
            ctx.comment(s, i, 'block');
            continue;
        }
        if (lineComments && c === '/' && src[i + 1] === '/') {
            const s = i;
            i = lineEnd(src, i);
            ctx.comment(s, i, 'line');
            continue;
        }
        ctx.tokens++;
        if (c === '"' || c === "'") {
            const s = i;
            i++;
            while (i < end) {
                if (src[i] === '\\') { i += 2; continue; }
                if (src[i] === c) { i++; break; }
                if (src[i] === '\n') break;
                i++;
            }
            ctx.literal(s, Math.min(i, end));
        } else if ((c === 'u' || c === 'U') && /^url\(\s*[^\s"')]/i.test(src.slice(i, i + 40))) {
            const s = i;
            const e = src.indexOf(')', i);
            i = e < 0 ? end : e + 1;
            ctx.literal(s, i);
        } else i++;
    }
}

function scanHtml(ctx) {
    const { src } = ctx;
    const end = src.length;
    const lower = src.toLowerCase();
    let i = 0;
    while (i < end) {
        if (src.startsWith('<!--', i)) {
            const s = i;
            const e = src.indexOf('-->', i + 4);
            i = e < 0 ? end : e + 3;
            ctx.comment(s, i, 'html');
            continue;
        }
        if (src.startsWith('<![CDATA[', i)) {
            const s = i;
            const e = src.indexOf(']]>', i);
            i = e < 0 ? end : e + 3;
            ctx.literal(s, i);
            continue;
        }
        const m = src[i] === '<' ? /^<(script|style)\b[^>]*>/i.exec(src.slice(i, i + 300)) : null;
        if (m) {
            const tag = m[1].toLowerCase();
            const bodyStart = i + m[0].length;
            const closeAt = lower.indexOf(`</${tag}`, bodyStart);
            const bodyEnd = closeAt < 0 ? end : closeAt;
            const inner = new Ctx(src.slice(bodyStart, bodyEnd));
            if (tag === 'script') scanJs(inner, !/\blang=["']?tsx?\b/.test(m[0]));
            else scanCss(inner, /lang=["']?(scss|less)/.test(m[0]));
            ctx.absorb(inner, bodyStart);
            i = bodyEnd;
            continue;
        }
        ctx.tokens++;
        i++;
    }
}

function scanHash(ctx, { lineStartOnly = false, strings = true, triple = false } = {}) {
    const { src } = ctx;
    const end = src.length;
    let i = 0;
    let atLineStart = true;
    let prevWs = true;
    while (i < end) {
        const c = src[i];
        if (c === '\n') { atLineStart = true; prevWs = true; i++; continue; }
        if (c === ' ' || c === '\t' || c === '\r') { prevWs = true; i++; continue; }
        if (c === '#' && (lineStartOnly ? atLineStart : prevWs)) {
            const s = i;
            i = lineEnd(src, i);
            ctx.comment(s, i, s === 0 && src[1] === '!' ? 'shebang' : 'line');
            continue;
        }
        const wasLineStart = atLineStart;
        atLineStart = false;
        prevWs = false;
        ctx.tokens++;
        if (strings && !lineStartOnly && (c === '"' || c === "'")) {
            const s = i;
            if (triple && src.startsWith(c.repeat(3), i)) {
                const e = src.indexOf(c.repeat(3), i + 3);
                i = e < 0 ? end : e + 3;
            } else {
                i++;
                while (i < end && src[i] !== c && src[i] !== '\n') i += src[i] === '\\' && c === '"' ? 2 : 1;
                if (src[i] === c) i++;
            }
            ctx.literal(s, Math.min(i, end));
        } else {
            if (lineStartOnly && wasLineStart) atLineStart = false;
            i++;
        }
    }
}

function scanJsonc(ctx) {
    const { src } = ctx;
    const end = src.length;
    let i = 0;
    while (i < end) {
        const c = src[i];
        if (isWs(c)) { i++; continue; }
        if (c === '/' && src[i + 1] === '/') {
            const s = i;
            i = lineEnd(src, i);
            ctx.comment(s, i, 'line');
            continue;
        }
        if (c === '/' && src[i + 1] === '*') {
            const s = i;
            const e = src.indexOf('*/', i + 2);
            i = e < 0 ? end : e + 2;
            ctx.comment(s, i, 'block');
            continue;
        }
        ctx.tokens++;
        if (c === '"') {
            const s = i;
            i++;
            while (i < end && src[i] !== '"' && src[i] !== '\n') i += src[i] === '\\' ? 2 : 1;
            i++;
            ctx.literal(s, Math.min(i, end));
        } else i++;
    }
}

export function scan(src, lang) {
    const ctx = new Ctx(src);
    switch (lang) {
        case 'ts': scanJs(ctx, false); break;
        case 'tsx':
        case 'js': scanJs(ctx, true); break;
        case 'swift': scanSwift(ctx); break;
        case 'kotlin': scanKotlin(ctx); break;
        case 'rust': scanRust(ctx); break;
        case 'py': scanPython(ctx); break;
        case 'sh': scanShell(ctx); break;
        case 'yaml': scanYaml(ctx); break;
        case 'sql': scanSql(ctx); break;
        case 'css': scanCss(ctx, false); break;
        case 'scss': scanCss(ctx, true); break;
        case 'html': scanHtml(ctx); break;
        case 'go': scanCLike(ctx, { goRaw: true }); break;
        case 'c': scanCLike(ctx, { continuation: true }); break;
        case 'java': scanCLike(ctx, { tripleQuote: true }); break;
        case 'toml': scanHash(ctx, { triple: true }); break;
        case 'graphql': scanHash(ctx, { triple: true }); break;
        case 'dockerfile': scanHash(ctx, { lineStartOnly: true, strings: false }); break;
        case 'env': scanHash(ctx); break;
        case 'jsonc': scanJsonc(ctx); break;
        default: throw new Error(`지원하지 않는 언어: ${lang}`);
    }
    ctx.comments.sort((a, b) => a.start - b.start);
    return { comments: ctx.comments, literals: ctx.literals, tokens: ctx.tokens };
}

export function signature(src, cutRanges, literals, lang = '') {
    const flags = new Uint8Array(src.length);
    for (const [a, b] of literals) flags.fill(2, a, b);
    for (const [a, b] of cutRanges) flags.fill(1, a, b);
    const word = /[\p{L}\p{N}_$]/u;
    const oper = /[-+*/%<>=!&|^~?:.@#]/;
    const markup = lang === 'html';
    const glue = (x, y) => !(x === '>' && y === '<') && ((word.test(x) && word.test(y)) || (!markup && oper.test(x) && oper.test(y)));
    let out = '';
    let pending = false;
    for (let k = 0; k < src.length; k++) {
        const c = src[k];
        if (flags[k] === 1 || (flags[k] === 0 && isWs(c))) { pending = true; continue; }
        if (flags[k] === 2) {
            out += c;
            pending = false;
            continue;
        }
        if (pending && out.length && glue(out[out.length - 1], c)) out += ' ';
        pending = false;
        out += c;
    }
    return out;
}
