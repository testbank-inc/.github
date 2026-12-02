import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildPyIndex } from './guards.mjs';
import { loadConfig, proveStrip, stripComments, findComments } from './lib.mjs';
import { parseAddedLines, violationsIn } from './check.mjs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { langOf, scan } from './tokenizer.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));

const cfg = loadConfig();

const texts = (src, lang) => scan(src, lang).comments.filter((c) => c.kind !== 'shebang').map((c) => src.slice(c.start, c.end));

const CASES = [
    ['ts', 'const a = "// no"; // yes\nconst b = `x ${ 1 /* in */ } // no`;', ['// yes', '/* in */']],
    ['ts', 'const r = /\\/\\/[/]/; // c\nconst d = 4 / 2; /* c2 */ const e = 1 / 3 / 5;', ['// c', '/* c2 */']],
    ['ts', "const s = 'it\\'s // not'; /* a */", ['/* a */']],
    ['tsx', 'const x = <a href="http://x">http://y // z {"//"}</a>; // real', ['// real']],
    ['tsx', 'const x = <div>{/* c */}<b />{ /* d */ }</div>;', ['/* c */', '/* d */']],
    ['tsx', 'const f = <T,>(v: T) => v; // after\nconst g = 1; // g', ['// after', '// g']],
    ['tsx', "const t = <p>don't // stop</p>; // tail", ['// tail']],
    ['ts', 'const a = x < y; // lt\nconst b = x > y; /* gt */', ['// lt', '/* gt */']],
    ['swift', 'let s = "a // b \\(x /* c */ + 1) d" // tail\n/* outer /* inner */ still */ let t = #"raw // x"#', ['/* c */', '// tail', '/* outer /* inner */ still */']],
    ['swift', 'let m = """\n// not\n"""\n/// doc', ['/// doc']],
    ['kotlin', 'val s = "a // b ${x /* c */}" // tail\nval r = """\n// raw\n"""\nval c = \'"\' /* k */', ['/* c */', '// tail', '/* k */']],
    ['rust', "let c = '/'; let l: &'a str = r#\"// raw\"#; // t\n/// doc\nfn f<'a>() {}", ['// t', '/// doc']],
    ['py', 'x = "# no"  # yes\ny = f"{a[\'#\']} # no"  # two\nz = """\n# no\n"""', ['# yes', '# two']],
    ['py', '"""mod doc"""\nimport os\n\n\ndef f():\n    """fn doc"""\n    return 1\n\n\nclass E(Exception):\n    """only"""\n', ['"""mod doc"""', '"""fn doc"""', '"""only"""']],
    ['sh', "echo 'a # b' \"c # d\" e#f # real\nx=$(echo \"# no\" # inner\n)\ncat <<EOF\n# body\nEOF\necho ${#arr[@]} $# # tail", ['# real', '# inner', '# tail']],
    ['yaml', "jobs:\na: 'x # y' # one\nb: \"q # r\"\nc: |\n  # block\n  text # still\nd: plain # two\n- run: |\n    echo hi # shell\n    # shell line\n  name: z # three", ['# one', '# two', '# shell', '# shell line', '# three']],
    ['yaml', "uses: actions/checkout@abc # v7.0.1\nurl: http://x/#frag\nq: don't # c", ['# v7.0.1', '# c']],
    ['sql', "select '-- no', \"x /* no */\" -- yes\n/* block */ select $$ -- no $$;", ['-- yes', '/* block */']],
    ['css', 'a { background: url(http://x/y.png); content: "/* no */"; } /* c */', ['/* c */']],
    ['scss', 'a { b: url(//x.png); } // c\n/* d */', ['// c', '/* d */']],
    ['html', '<div><!-- c --></div><script>const a = "<!-- no -->"; // js\n</script><style>/* css */</style>', ['<!-- c -->', '// js', '/* css */']],
    ['toml', 'a = "x # y" # c\nb = \'\'\'\n# no\n\'\'\'', ['# c']],
    ['dockerfile', 'FROM x # not a comment\n# real\nRUN echo "# no"', ['# real']],
    ['env', 'A=1 # c\nB="x # y"\n#d\nC=a#b', ['# c', '#d']],
    ['go', 'var s = `// raw`\nvar r = \'/\' // t', ['// t']],
    ['jsonc', '{ "a": "// no", // c\n "b": 1 /* d */ }', ['// c', '/* d */']],
    ['c', 'char c = \'"\'; const char *s = "/* no */"; // yes', ['// yes']],
    ['ts', 'if (true) /[/*]/.test("x");\nlet a = 2; a++ /1// real', ['// real']],
    ['ts', 'const s = `${1}${/[/*]/.source}`; // real', ['// real']],
    ['tsx', 'const x = <C<string>>http://example.com</C>; // real', ['// real']],
    ['sh', "cat <<123\n# body\n123\ncat <<E\"OF\"\n# body\nEOF\ncat <<<EOF # real", ['# real']],
    ['sh', 'printf x foo\\\n#bar\necho $ # real', ['# real']],
    ['sh', 'echo ${x:-$(echo hi # real\n)}', ['# real']],
    ['kotlin', 'val s = $$"""literal ${x /* text */}"""', []],
    ['swift', 'let r = #/https://example.com/#', []],
    ['yaml', '|\n  # data\n', []],
    ['yaml', "steps:\n  - run: >\n      echo a # note\n      echo b", []],
    ['yaml', "a: x-' # real\nb: 1", ['# real']],
    ['yaml', "steps:\n  - run: |\n      echo hello # real\n  - shell: python\n    run: |\n      print('ok') # data", ['# real']],
    ['c', 'int x = 0; // c \\\n x = 1;\nint y;', ['// c \\\n x = 1;']],
    ['yaml', 'data: |2\n    indented\n  # payload\nk: 1', []],
    ['yaml', 'steps:\n  - shell: python\n# prettier-ignore\n    run: |\n      print(1) # payload', ['# prettier-ignore']],
    ['yaml', 'defaults:\n  run:\n    shell: cmd\njobs:\n  a:\n    steps:\n      - run: |\n          echo # payload', []],
    ['ts', 'let a = 0;\na\n++/[/*]/.lastIndex;', []],
    ['sh', '(cat <<123\n# payload\n123\n)', []],
    ['sh', 'n=1\n((n <<= 1))\n# real', ['# real']],
];

for (const [lang, src, want] of CASES) {
    test(`${lang}: ${src.slice(0, 40).replace(/\n/g, '⏎')}`, () => {
        assert.deepEqual(texts(src, lang), want);
    });
}

test('확장자별 언어 판정', () => {
    assert.equal(langOf('a/b.tsx'), 'tsx');
    assert.equal(langOf('Dockerfile.dev'), 'dockerfile');
    assert.equal(langOf('.env.example'), 'env');
    assert.equal(langOf('x/tsconfig.base.json'), 'jsonc');
    assert.equal(langOf('package.json'), null);
    assert.equal(langOf('README.md'), null);
});

test('허용 목록: 동작용 표시는 통과하고 설명 주석은 막는다', () => {
    const ok = [
        ['ts', '#!/usr/bin/env node\n// eslint-disable-next-line no-console\n// @ts-expect-error x\n/// <reference types="vite/client" />\nconst a = /*#__PURE__*/ f(); // prettier-ignore\n// test-rules: guard — 돈\n/* webpackChunkName: "x" */'],
        ['py', '#!/usr/bin/env python3\n# -*- coding: utf-8 -*-\nimport a  # noqa: F401\nx = 1  # type: ignore\n'],
        ['yaml', 'uses: a/b@abc # v1.2.3\n# zizmor: ignore[x]\n# yaml-language-server: $schema=x'],
        ['swift', '// swiftlint:disable force_cast\n// swift-tools-version: 5.9'],
        ['dockerfile', '# syntax=docker/dockerfile:1\nFROM x'],
    ];
    for (const [lang, src] of ok) assert.deepEqual(findComments(src, lang, cfg).comments.filter((c) => !c.allowed), [], src);
    const bad = findComments('const a = 1; // 설명\n', 'ts', cfg).comments.filter((c) => !c.allowed);
    assert.equal(bad.length, 1);
});

test('새로 추가된 줄만 위반으로 센다', () => {
    const src = 'a(); // 옛 주석\nb(); // 새 주석\n';
    const found = violationsIn(src, 'x.ts', 'ts', cfg, new Set([2]));
    assert.deepEqual(found.map((v) => v.line), [2]);
    assert.equal(violationsIn(src, 'x.ts', 'ts', cfg, null).length, 2);
});

test('diff 에서 추가된 줄 번호를 읽는다', () => {
    const diff = [
        'diff --git a/x.ts b/x.ts', '--- a/x.ts', '+++ b/x.ts',
        '@@ -1,0 +2 @@', '+++ counter;',
        '@@ -9 +10,0 @@', '-gone',
        '@@ -20,0 +22 @@', '+// real',
        'diff --git a/a b.ts b/a b.ts', '--- a/a b.ts', '+++ b/a b.ts\t',
        '@@ -0,0 +1 @@', '+x',
        'diff --git "a/q\\t.ts" "b/q\\t.ts"', '--- "a/q\\t.ts"', '+++ "b/q\\t.ts"',
        '@@ -0,0 +1,2 @@', '+a', '+b',
    ].join('\n');
    const got = parseAddedLines(diff);
    assert.deepEqual([...got.get('x.ts')], [2, 22]);
    assert.deepEqual([...got.get('a b.ts')], [1]);
    assert.deepEqual([...got.get('q\t.ts')], [1, 2]);
});

const PROVE = [
    ['ts', '// head\nimport a from "a";\n\n// mid\n\nconst x = 1; // tail\n/* block\n   two */\nconst y = a /* c */ + 1;\nreturn /*\n*/ x;\n'],
    ['tsx', 'const v = (\n    <div>\n        {/* c */}\n        <b>hi</b> {/* d */} there\n    </div>\n);\n'],
    ['py', '# c\nimport os  # tail\n\n\ndef f():\n    """doc"""\n    return os  # x\n\n\nclass E(Exception):\n    """kept"""\n'],
    ['sh', '#!/bin/sh\n# c\necho a # b\n\n# d\n\necho c\n'],
    ['yaml', '# c\na: 1 # t\n\n# d\n\nb: |\n  # keep? shell? no\n  x\n'],
    ['swift', '/// doc\nfunc f() { // t\n    let a = 1 // u\n}\n'],
    ['kotlin', '/** doc */\nfun f() = 1 // t\n'],
    ['rust', '//! mod\n/// d\nfn f() {} // t\n'],
    ['sql', '-- c\nselect 1; -- t\n'],
    ['css', '/* c */\na { b: c; /* t */ }\n'],
];

for (const [lang, src] of PROVE) {
    test(`제거 증명 ${lang}`, () => {
        const res = stripComments(src, lang, cfg);
        assert.ok(!res.error, res.error);
        const proof = proveStrip(src, res.out, lang, cfg, res);
        assert.ok(proof.ok, proof.reason);
        assert.equal(findComments(res.out, lang, cfg).comments.filter((c) => !c.allowed).length, 0);
    });
}

test('제거 모양: 줄째·줄 끝·연속 빈 줄·블록 줄바꿈', () => {
    const out = (src, lang = 'ts') => stripComments(src, lang, cfg).out;
    assert.equal(out('a();\n\n// c\n\nb();\n'), 'a();\n\nb();\n');
    assert.equal(out('// c\n\nb();\n'), 'b();\n');
    assert.equal(out('b();\n// c\n'), 'b();\n');
    assert.equal(out('a(); // c\n'), 'a();\n');
    assert.equal(out('a(/* c */ 1);\n'), 'a(1);\n');
    assert.equal(out('return /*\n*/ x;\n'), 'return\nx;\n');
    assert.equal(out('<p>{/* c */}</p>\n', 'tsx'), '<p></p>\n');
    assert.equal(out('x = 1  # c\n', 'py'), 'x = 1\n');
});

test('docstring 만 있는 몸통은 지우지 않는다', () => {
    const src = 'def f():\n    """only"""\n\n\ndef g():\n    """doc"""\n    return 1\n';
    const res = stripComments(src, 'py', cfg);
    assert.equal(res.out, 'def f():\n    """only"""\n\n\ndef g():\n    return 1\n');
});

test('토큰이 붙는 제거는 간격을 남긴다', () => {
    const src = 'let a=1; a+/*x*/+ +a; a';
    const res = stripComments(src, 'ts', cfg);
    assert.equal(res.out, 'let a=1; a+ + +a; a');
    assert.ok(proveStrip(src, res.out, 'ts', cfg, res).ok);
    const bad = proveStrip(src, 'let a=1; a++ +a; a', 'ts', cfg, res);
    assert.equal(bad.ok, false);
});

test('U+2028 이 든 블록 주석은 줄바꿈으로 대신한다', () => {
    const res = stripComments('function f(){return/* */42}', 'ts', cfg);
    assert.ok(/\n/.test(res.out), JSON.stringify(res.out));
});

test('셸에서 이어쓰기 바로 아래 주석 줄은 지우지 않는다', () => {
    const src = "printf '%s\\n' a \\\n# c\nprintf '%s\\n' b\n";
    assert.equal(stripComments(src, 'sh', cfg).out, src);
});

test('두 번째 리뷰 반영: 간격·이스케이프·가드', () => {
    const gap = stripComments('return sizeof/* c */한;', 'c', cfg);
    assert.equal(gap.out, 'return sizeof 한;');
    const esc = stripComments("printf a \\  # c\nprintf b\n", 'sh', cfg);
    assert.equal(esc.out, "printf a \\ \nprintf b\n");
    const html = stripComments('<pre>+<!-- c -->+</pre>', 'html', cfg);
    assert.equal(html.out, '<pre>++</pre>');
    assert.ok(proveStrip('<pre>+<!-- c -->+</pre>', html.out, 'html', cfg, html).ok);
    const even = findComments('printf x foo\\\\\n# real\n', 'sh', cfg).comments.filter((c) => !c.allowed);
    assert.equal(even.length, 1);
});

function configWith(exceptions, today) {
    const dir = mkdtempSync(join(tmpdir(), 'no-comments-test-'));
    const file = join(dir, 'config.json');
    writeFileSync(file, JSON.stringify({ allow: [], exclude: [], exceptions }));
    const before = process.env.NO_COMMENTS_TODAY;
    process.env.NO_COMMENTS_TODAY = today;
    try {
        return { file, cfg: loadConfig(file) };
    } finally {
        if (before === undefined) delete process.env.NO_COMMENTS_TODAY;
        else process.env.NO_COMMENTS_TODAY = before;
    }
}

test('인라인 allow 주석은 더 이상 통과하지 않는다', () => {
    const found = findComments('const a = 1; // no-comments: allow — 이유\n', 'ts', cfg).comments.filter((c) => !c.allowed);
    assert.equal(found.length, 1);
    assert.ok(!JSON.stringify(cfg.raw.allow).includes('no-comments: allow'));
});

test('예외: 경로·줄 패턴 또는 줄 범위가 맞고 만료 전이면 통과한다', () => {
    const { cfg: c } = configWith([
        { path: 'a/**/*.ts', pattern: 'legacy', reason: '이관 중', expires: '2999-01-01' },
        { path: 'b/x.ts', lines: [2, 2], reason: '오인', expires: '2999-01-01' },
    ], '2026-12-02');
    const src = 'const a = 1; // legacy note\nconst b = 2; // other\n';
    assert.deepEqual(findComments(src, 'ts', c, 'a/q/x.ts').comments.map((x) => !!x.allowed), [true, false]);
    assert.deepEqual(findComments(src, 'ts', c, 'b/x.ts').comments.map((x) => !!x.allowed), [false, true]);
    assert.deepEqual(findComments(src, 'ts', c, 'c/x.ts').comments.map((x) => !!x.allowed), [false, false]);
});

test('만료된 예외는 허용하지 않고 검사기를 실패시킨다', () => {
    const { cfg: c, file } = configWith([{ path: 'a/x.ts', pattern: 'legacy', reason: '이관 중', expires: '2026-12-01' }], '2026-12-02');
    assert.equal(c.expired.length, 1);
    assert.equal(findComments('a(); // legacy\n', 'ts', c, 'a/x.ts').comments[0].allowed, null);
    const run = spawnSync('node', [join(HERE, 'check.mjs'), '--config', file, 'scripts/no-comments/lib.mjs'], { encoding: 'utf8', env: { ...process.env, NO_COMMENTS_TODAY: '2026-12-02' } });
    assert.equal(run.status, 1, run.stdout + run.stderr);
    assert.match(run.stdout, /만료된 예외/);
});

test('예외 항목은 이유·만료일·경로·패턴(또는 줄 범위)이 모두 있어야 한다', () => {
    const bad = [
        [{ path: 'a', pattern: 'x', reason: '', expires: '2999-01-01' }],
        [{ path: 'a', pattern: 'x', reason: 'r' }],
        [{ pattern: 'x', reason: 'r', expires: '2999-01-01' }],
        [{ path: 'a', reason: 'r', expires: '2999-01-01' }],
        [{ path: 'a', pattern: 'x', lines: [1, 2], reason: 'r', expires: '2999-01-01' }],
    ];
    for (const list of bad) assert.throws(() => configWith(list, '2026-12-02'), /exceptions\[0\]/);
});

const BASE_FILE = ['// header', 'export function f(a: number) {', '  const x = a; // keep x', '  return x; // result', '}', ''].join('\n');
const FEATURE_FILE = BASE_FILE.replace('return x; // result', 'return x + 1; // plus');
const OTHER_FILE = BASE_FILE.replace('return x; // result', 'return x * 2; // times');
const RESOLVED = ['export function f(a: number) {', '  const x = a;', '  return x + 1;', '}', ''].join('\n');

function repo() {
    const dir = mkdtempSync(join(tmpdir(), 'no-comments-repo-'));
    const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_EDITOR: 'true' };
    const run = (cmd, ...args) => spawnSync(cmd, args, { cwd: dir, encoding: 'utf8', env });
    const git = (...args) => run('git', ...args);
    const put = (text) => writeFileSync(join(dir, 'a.ts'), text);
    const commit = (message) => { git('add', '-A'); return git('commit', '-q', '-m', message); };
    const strip = () => run('node', join(HERE, 'strip.mjs'), '--write', 'a.ts');
    const resolve = () => run('bash', join(HERE, 'resolve-conflict.sh'), 'a.ts');
    const read = () => readFileSync(join(dir, 'a.ts'), 'utf8');
    git('init', '-q', '-b', 'main');
    put(BASE_FILE);
    commit('base');
    return { git, put, commit, strip, resolve, read };
}

test('충돌 해소 스크립트: 기능 PR 이 주석 제거된 main 위로 rebase — 기능 변경을 살리고 주석만 다시 지운다', () => {
    const r = repo();
    r.git('switch', '-q', '-c', 'feature');
    r.put(FEATURE_FILE);
    r.commit('feature');
    r.git('switch', '-q', 'main');
    r.strip();
    r.commit('strip');
    r.git('switch', '-q', 'feature');
    assert.notEqual(r.git('rebase', 'main').status, 0);
    const res = r.resolve();
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.equal(r.git('rebase', '--continue').status, 0);
    assert.equal(r.read(), RESOLVED);
});

test('충돌 해소 스크립트: 기능 PR 이 merge 로 따라잡을 때도 같다', () => {
    const r = repo();
    r.git('switch', '-q', '-c', 'feature');
    r.put(FEATURE_FILE);
    r.commit('feature');
    r.git('switch', '-q', 'main');
    r.strip();
    r.commit('strip');
    r.git('switch', '-q', 'feature');
    assert.notEqual(r.git('merge', 'main').status, 0);
    assert.equal(r.resolve().status, 0);
    assert.equal(r.git('commit', '-q', '--no-edit').status, 0);
    assert.equal(r.read(), RESOLVED);
});

test('충돌 해소 스크립트: 주석 제거 PR 이 main 을 따라잡을 때 — main 쪽을 받고 다시 지운다', () => {
    const r = repo();
    r.git('switch', '-q', '-c', 'strip');
    r.strip();
    r.commit('strip');
    r.git('switch', '-q', 'main');
    r.put(FEATURE_FILE);
    r.commit('feature');
    r.git('switch', '-q', 'strip');
    assert.notEqual(r.git('rebase', 'main').status, 0);
    const res = r.resolve();
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.equal(r.git('rebase', '--continue').status, 0);
    assert.equal(r.read(), RESOLVED);
});

test('충돌 해소 스크립트: 양쪽에 주석 제거 말고 다른 변경이 있으면 손대지 않고 수동으로 넘긴다', () => {
    const r = repo();
    r.git('switch', '-q', '-c', 'feature');
    r.put(FEATURE_FILE);
    r.commit('feature');
    r.git('switch', '-q', 'main');
    r.put(OTHER_FILE);
    r.commit('other');
    r.git('switch', '-q', 'feature');
    assert.notEqual(r.git('rebase', 'main').status, 0);
    const res = r.resolve();
    assert.equal(res.status, 1);
    assert.match(res.stderr, /수동/);
    assert.match(r.read(), /<<<<<<</);
});

test('런타임에 docstring 을 읽는 파이썬 파일은 docstring 을 지우지 않는다', () => {
    const sources = {
        doc: '"""Usage: x"""\nimport sys  # c\nprint(__doc__)\n',
        click: '"""Run it."""\nimport click  # c\n\n\n@click.command()\ndef main():\n    """Do the thing."""\n',
        doctest: 'def f():\n    """\n    >>> f()\n    1\n    """  # c\n    return 1\n',
        fastapi: 'from fastapi import FastAPI  # c\n\napp = FastAPI()\n\n\n@app.get("/")\ndef root():\n    """Root."""\n    return 1\n',
        tool: 'import x\n\n\n@tool\ndef run():\n    """Run."""  # c\n',
    };
    for (const [name, src] of Object.entries(sources)) {
        const res = stripComments(src, 'py', cfg, `m/${name}.py`);
        assert.ok(res.guard, name);
        assert.ok(res.out.includes('"""'), `${name}: docstring 이 지워졌다`);
        assert.ok(!res.out.includes('# c'), `${name}: # 주석은 지워야 한다`);
        assert.ok(proveStrip(src, res.out, 'py', cfg, res, `m/${name}.py`).ok, name);
    }
    const plain = stripComments('def f():\n    """doc"""\n    return 1  # c\n', 'py', cfg, 'm/plain.py');
    assert.equal(plain.guard ?? null, null);
    assert.equal(plain.out, 'def f():\n    return 1\n');
});

test('런타임 읽기 파일에서 docstring 이 바뀌면 증명이 실패한다', () => {
    const src = '"""Usage: x"""\nprint(__doc__)  # c\n';
    const res = stripComments(src, 'py', cfg, 'm/a.py');
    assert.ok(proveStrip(src, res.out, 'py', cfg, res, 'm/a.py').ok);
    const broken = proveStrip(src, 'print(__doc__)\n', 'py', cfg, res, 'm/a.py');
    assert.equal(broken.ok, false);
    assert.match(broken.reason, /런타임에 읽는/);
});

test('다른 파일이 X.__doc__ 를 읽거나 같은 폴더에서 __doc__ 를 읽으면 docstring 을 지우지 않는다', () => {
    const dir = mkdtempSync(join(tmpdir(), 'no-comments-py-'));
    const run = (...args) => spawnSync('git', args, { cwd: dir, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' } });
    run('init', '-q');
    writeFileSync(join(dir, 'reader.py'), 'import setup_mod\nprint(setup_mod.__doc__)\n');
    writeFileSync(join(dir, 'setup_mod.py'), '"""Setup help."""\nx = 1  # c\n');
    writeFileSync(join(dir, 'other.py'), '"""Other."""\ny = 1\n');
    run('add', '-A');
    const index = buildPyIndex(dir);
    const withIndex = { ...cfg, pyIndex: index };
    const named = stripComments('"""Setup help."""\nx = 1  # c\n', 'py', withIndex, 'setup_mod.py');
    assert.match(named.guard.reason, /setup_mod\.__doc__/);
    assert.ok(named.out.includes('"""Setup help."""'));
    const sameDir = stripComments('"""Other."""\ny = 1\n', 'py', withIndex, 'other.py');
    assert.match(sameDir.guard.reason, /같은 폴더/);
    const elsewhere = stripComments('"""Far."""\nz = 1\n', 'py', withIndex, 'sub/far.py');
    assert.equal(elsewhere.guard ?? null, null);
    assert.equal(elsewhere.out, 'z = 1\n');
});

test('다른 언어: 런타임에 주석을 읽는 경로는 지우지 않는다', () => {
    const rust = stripComments('use clap::Parser;\n/// 도움말\n#[derive(Parser)]\nstruct A {\n    // 일반\n    x: u8,\n}\n', 'rust', cfg, 'a.rs');
    assert.ok(rust.out.includes('/// 도움말'));
    assert.ok(!rust.out.includes('// 일반'));
    const doctest = stripComments('/// 설명\n/// ```\n/// assert!(true);\n/// ```\nfn f() {}\n', 'rust', cfg, 'b.rs');
    assert.ok(doctest.out.includes('assert!(true)'));
    const raw = stripComments("const me = readFileSync(__filename, 'utf8'); // c\n", 'ts', cfg, 'a.ts');
    assert.equal(raw.out, "const me = readFileSync(__filename, 'utf8'); // c\n");
    const toStr = stripComments('const body = fn.toString().replace(/a/g, "b"); // c\n', 'ts', cfg, 'c.ts');
    assert.ok(toStr.out.includes('// c'));
    const usage = stripComments("#!/bin/sh\n# 사용법: x\nusage() { sed -n 's/^# //p' \"$0\"; }\n", 'sh', cfg, 'd.sh');
    assert.ok(usage.out.includes('# 사용법'));
    const sqlc = findComments('-- name: GetUser :one\nselect 1; -- 설명\n', 'sql', cfg, 'q.sql').comments.map((c) => !!c.allowed);
    assert.deepEqual(sqlc, [true, false]);
    const map = findComments('x();\n//# sourceMappingURL=a.js.map\n', 'js', cfg, 'a.js').comments.map((c) => !!c.allowed);
    assert.deepEqual(map, [true]);
});

test('?raw 로 가져와 쓰이는 파일은 전체 유지, 다른 파일을 import.meta 로 읽는 파일은 해당 없음', () => {
    const dir = mkdtempSync(join(tmpdir(), 'no-comments-raw-'));
    const run = (...args) => spawnSync('git', args, { cwd: dir, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' } });
    run('init', '-q');
    writeFileSync(join(dir, 'user.ts'), "import q from './query.sql?raw';\nexport { q };\n");
    writeFileSync(join(dir, 'query.sql'), '-- 설명\nselect 1;\n');
    run('add', '-A');
    const withIndex = { ...cfg, pyIndex: buildPyIndex(dir) };
    const sql = stripComments('-- 설명\nselect 1;\n', 'sql', withIndex, 'query.sql');
    assert.equal(sql.out, '-- 설명\nselect 1;\n');
    const sibling = stripComments("const t = readFileSync(new URL('../src/a.ts', import.meta.url), 'utf8'); // c\n", 'ts', cfg, 'v.ts');
    assert.equal(sibling.guard ?? null, null);
    assert.equal(sibling.out, "const t = readFileSync(new URL('../src/a.ts', import.meta.url), 'utf8');\n");
    const self = stripComments("const t = readFileSync(fileURLToPath(import.meta.url), 'utf8'); // c\n", 'ts', cfg, 'w.ts');
    assert.ok(self.guard);
});

test('codex P2-1: docstring 안의 __doc__ 글자만으로는 유지·허용되지 않는다', () => {
    const src = 'def f():\n    """__doc__ 를 읽는 게 아니라 글자만 있다. getdoc, pydoc, @tool"""\n    return 1  # c\n';
    const res = stripComments(src, 'py', cfg, 'm/words.py');
    assert.equal(res.guard ?? null, null);
    assert.equal(res.out, 'def f():\n    return 1\n');
    const viol = findComments(src, 'py', cfg, 'm/words.py').comments.filter((c) => !c.allowed);
    assert.equal(viol.length, 2);
    const reads = findComments('def f():\n    """설명"""\n    return f.__doc__\n', 'py', cfg, 'm/reads.py').comments.filter((c) => !c.allowed);
    assert.equal(reads.length, 0);
});

test('codex P2-2: 한 줄 여러 import 와 별칭 도구 데코레이터도 docstring 을 유지한다', () => {
    const multi = stripComments('import os, click  # c\n\n\ndef f():\n    """도움말"""\n', 'py', cfg, 'm/multi.py');
    assert.ok(multi.guard);
    assert.ok(multi.out.includes('"""도움말"""'));
    const typer = stripComments('import os, sys, typer.testing\n\n\ndef f():\n    """도움말"""\n', 'py', cfg, 'm/typer.py');
    assert.ok(typer.guard);
    const alias = stripComments('from x import tool as fn_tool  # c\n\n\n@fn_tool\ndef run():\n    """설명"""\n', 'py', cfg, 'm/alias.py');
    assert.ok(alias.guard);
    assert.ok(alias.out.includes('"""설명"""'));
    const paren = stripComments('from x import (\n    other,\n    function_tool as ft,\n)\n\n\n@ft(name="a")\ndef run():\n    """설명"""\n', 'py', cfg, 'm/paren.py');
    assert.ok(paren.guard);
    const plain = stripComments('from x import tool_helper\n\n\ndef run():\n    """설명"""\n', 'py', cfg, 'm/helper.py');
    assert.equal(plain.guard ?? null, null);
});

test("codex P2-3: awk '…; print' \"$0\" 처럼 따옴표 안에 ; 가 있어도 셸 도움말 파일은 전체 유지", () => {
    const awk = stripComments("#!/bin/sh\n# 사용법: x\nusage() { awk 'NR>1 && /^#/ {sub(/^# ?/, \"\"); print}; /^$/ {exit}' \"$0\"; }\n", 'sh', cfg, 'u.sh');
    assert.ok(awk.guard);
    assert.ok(awk.out.includes('# 사용법'));
    const cont = stripComments("#!/bin/sh\n# 사용법: y\nusage() {\n  sed -n '2,/^$/p' \\\n    \"$0\"\n}\n", 'sh', cfg, 'v.sh');
    assert.ok(cont.guard);
    const redirect = stripComments('#!/bin/sh\n# 사용법: z\nwhile read -r l; do echo "$l"; done < "$0"\n', 'sh', cfg, 'w.sh');
    assert.ok(redirect.guard);
    const unrelated = stripComments('#!/bin/sh\n# 설명\necho "$1"\n', 'sh', cfg, 'x.sh');
    assert.equal(unrelated.guard ?? null, null);
});

test('codex P2-4: inspect.getcomments·getsource 를 쓰는 파일은 일반 주석도 지우지 않는다', () => {
    for (const call of ['inspect.getcomments(f)', 'inspect.getsource(f)', 'getsourcelines(f)']) {
        const src = `import inspect\n\n\ndef f():\n    """doc"""  # note\n    return ${call}\n`;
        const res = stripComments(src, 'py', cfg, 'm/src.py');
        assert.ok(res.guard?.keepAll, call);
        assert.equal(res.out, src, call);
    }
});
