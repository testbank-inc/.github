import { execFileSync } from 'node:child_process';
import { basename, dirname } from 'node:path';

const PY_CLI_LIBS = new Set(['click', 'typer', 'fire', 'docopt', 'cleo', 'cliff']);
const PY_FRAMEWORKS = new Set(['fastapi', 'pydantic', 'pydantic_ai', 'mcp', 'fastmcp', 'flask_restx', 'flask_restful', 'flasgger', 'apispec', 'strawberry', 'graphene', 'smolagents', 'llama_index']);
const PY_TOOL_NAMES = new Set(['tool', 'beta_tool', 'function_tool', 'tool_plain', 'tool_use']);

const PY_KEEP_ALL = [
    [/\binspect\.(?:getsource|getsourcelines|getsourcefile|getcomments)\b|\b(?:getsource|getsourcelines|getcomments)\(/, 'inspect 로 소스·주석을 읽는다'],
    [/(?:open|read_text|read_bytes)\(\s*[^)]*__file__|Path\(\s*__file__\s*\)\s*\.(?:read_text|read_bytes|open)/, '자기 소스를 읽는다(__file__)'],
];

const PY_DOC_RULES = [
    [/__doc__/, '__doc__ 를 읽는다'],
    [/\bgetdoc\b|\bget_docstring\b/, 'docstring 을 읽는다(inspect.getdoc·ast.get_docstring)'],
    [/\bpydoc\b/, 'pydoc 이 docstring 을 읽는다'],
    [/\bdoctest\b/, 'doctest 모듈이 docstring 을 시험으로 돌린다'],
    [/^\s*@(?:[\w.]*\.)?(?:tool|beta_tool|function_tool|tool_plain|tool_use)\w*\b/m, '도구 데코레이터가 docstring 을 설명으로 쓴다'],
];

const JS_KEEP_ALL_CODE = [
    [/Function\.prototype\.toString|\bnew Function\(|\.toString\(\)\s*\.\s*(?:match|replace|split|includes|indexOf|slice|test)\b/, '함수 소스 문자열을 읽는다'],
    [/readFileSync\(\s*(?:__filename|fileURLToPath\(\s*import\.meta\.url\s*\)|import\.meta\.url|new URL\(\s*import\.meta\.url\s*\))/, '자기 소스를 텍스트로 읽는다'],
];

const JS_KEEP_ALL_RAW = [[/@ngInject/, 'AngularJS 가 주석으로 주입을 정한다']];

const JS_KEEP_DOC = [[/\b(?:swagger-jsdoc|typia|tsoa|ts-json-schema-generator|typescript-json-schema|react-docgen)\b/, 'JSDoc 을 읽는 도구가 있다']];

const RUST_KEEP_DOC = [[/\b(?:clap|structopt|argh|bpaf|schemars|utoipa|poem_openapi|async_graphql|specta|ts_rs|pyo3|okapi|aide)\b/, '매크로가 문서 주석을 도움말·스키마·docstring 으로 쓴다']];

const SH_SELF = '\\$\\{?(?:0|BASH_SOURCE)';
const SH_KEEP_ALL = [
    [new RegExp(`\\b(?:sed|grep|awk|head|tail|cat|less|more|nl|cut|tr)\\b[^\\n]*${SH_SELF}`), '자기 파일의 주석을 읽어 도움말로 쓴다'],
    [new RegExp(`<\\s*"?${SH_SELF}`), '자기 파일을 읽는다'],
];

function firstMatch(src, rules) {
    for (const [re, reason] of rules) if (re.test(src)) return reason;
    return null;
}

function blankComments(src, comments) {
    if (!comments.length) return src;
    let out = '';
    let at = 0;
    for (const c of comments) {
        out += src.slice(at, c.start) + src.slice(c.start, c.end).replace(/[^\n]/g, ' ');
        at = c.end;
    }
    return out + src.slice(at);
}

function pyImports(code) {
    const modules = new Set();
    const toolAliases = new Set();
    for (const m of code.matchAll(/^[ \t]*import[ \t]+([^\n#]+)/gm)) {
        for (const part of m[1].split(',')) modules.add(part.trim().split(/\s+/)[0].split('.')[0]);
    }
    for (const m of code.matchAll(/^[ \t]*from[ \t]+([\w.]+)[ \t]+import[ \t]+(\([^)]*\)|[^\n]*)/gm)) {
        modules.add(m[1].split('.')[0]);
        for (const part of m[2].replace(/[()]/g, ' ').split(',')) {
            const [name, , alias] = part.trim().split(/\s+/);
            if (name && PY_TOOL_NAMES.has(name)) toolAliases.add(alias ?? name);
        }
    }
    return { modules, toolAliases };
}

export function buildPyIndex(root) {
    const names = new Set();
    const readerDirs = new Set();
    const rawNames = new Set();
    const STOP = new Set(['self', 'cls', 'func', 'fn', 'f', 'obj', 'wrapped', 'wrapper', 'function', 'callback', 'handler', 'method', 'meth', 'cmd', 'command', 'item', 'x', 'target', 'view', 'inner', 'decorated']);
    const grep = (args) => {
        try {
            return execFileSync('git', ['grep', ...args, '--', '*.py'], { cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
        } catch {
            return '';
        }
    };
    for (const m of grep(['-hIoE', '[A-Za-z_][A-Za-z0-9_.]*\\.__doc__|getdoc\\([[:space:]]*[A-Za-z_][A-Za-z0-9_.]*']).split('\n')) {
        for (const seg of m.replace(/\.__doc__$/, '').replace(/^getdoc\(\s*/, '').split('.')) {
            if (seg && !seg.startsWith('__') && !STOP.has(seg)) names.add(seg);
        }
    }
    for (const file of grep(['-lIE', '[A-Za-z_][A-Za-z0-9_]*\\.__doc__|getdoc\\(']).split('\n').filter(Boolean)) readerDirs.add(dirname(file));
    try {
        const raw = execFileSync('git', ['grep', '-hIoE', '[\'"][^\'"]+\\?raw[\'"]', '--', '*.ts', '*.tsx', '*.js', '*.jsx', '*.mjs', '*.vue'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
        for (const m of raw.split('\n')) {
            const name = basename(m.replace(/^['"]|\?raw['"]$/g, ''));
            if (name) rawNames.add(name);
        }
    } catch {
        rawNames.clear();
    }
    return { names, readerDirs, rawNames };
}

function pyDefs(src) {
    return [...src.matchAll(/^\s*(?:async\s+)?(?:def|class)\s+(\w+)/gm)].map((m) => m[1]);
}

export function runtimeGuard(src, lang, path, index, comments) {
    if (index?.rawNames && path && index.rawNames.has(basename(path))) return { reason: '?raw 로 텍스트로 가져와 쓰인다', keepAll: true };
    const code = blankComments(src, comments);
    if (lang === 'py') {
        const all = firstMatch(code, PY_KEEP_ALL);
        if (all) return { reason: all, keepAll: true };
        let reason = firstMatch(code, PY_DOC_RULES);
        const { modules, toolAliases } = pyImports(code);
        if (!reason && [...modules].some((m) => PY_CLI_LIBS.has(m))) reason = 'CLI 라이브러리가 docstring 으로 도움말을 만든다';
        if (!reason && [...modules].some((m) => PY_FRAMEWORKS.has(m) || (m.startsWith('langchain')))) reason = '프레임워크가 docstring 을 설명으로 쓴다';
        if (!reason && [...toolAliases].some((alias) => new RegExp(`^[ \\t]*@[ \\t]*${alias}\\b`, 'm').test(code))) reason = '도구 데코레이터가 docstring 을 설명으로 쓴다';
        if (!reason && comments.some((c) => c.kind === 'docstring' && src.slice(c.start, c.end).includes('>>>'))) reason = 'docstring 안의 doctest(>>>)';
        if (!reason && index && path) {
            const mod = basename(path, '.py') === '__init__' ? basename(dirname(path)) : basename(path, '.py');
            const hit = [mod, ...pyDefs(code)].find((n) => index.names.has(n));
            if (hit) reason = `다른 파일이 ${hit}.__doc__ 를 읽는다`;
            else if (index.readerDirs.has(dirname(path))) reason = '같은 폴더의 파일이 __doc__ 를 읽는다';
        }
        return reason ? { reason, keepKinds: new Set(['docstring']) } : null;
    }
    if (lang === 'ts' || lang === 'tsx' || lang === 'js') {
        const all = firstMatch(code, JS_KEEP_ALL_CODE) ?? firstMatch(src, JS_KEEP_ALL_RAW);
        if (all) return { reason: all, keepAll: true };
        const doc = firstMatch(code, JS_KEEP_DOC);
        return doc ? { reason: doc, keepKinds: new Set(['doc']) } : null;
    }
    if (lang === 'rust') {
        const doc = firstMatch(code, RUST_KEEP_DOC);
        return doc ? { reason: doc, keepKinds: new Set(['doc']) } : null;
    }
    if (lang === 'sh') {
        const all = firstMatch(code.replace(/\\\n/g, ' '), SH_KEEP_ALL);
        return all ? { reason: all, keepAll: true } : null;
    }
    return null;
}
