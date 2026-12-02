import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ENV = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };

function repoWithBaseConfig(baseConfig) {
    const dir = mkdtempSync(join(tmpdir(), 'no-comments-ci-'));
    const run = (cmd, ...args) => spawnSync(cmd, args, { cwd: dir, encoding: 'utf8', env: ENV });
    const git = (...args) => run('git', ...args);
    const put = (path, text) => {
        mkdirSync(dirname(join(dir, path)), { recursive: true });
        writeFileSync(join(dir, path), text);
    };
    git('init', '-q', '-b', 'main');
    put('a.ts', 'export const a = 1;\n');
    if (baseConfig) put('scripts/no-comments/config.json', JSON.stringify(baseConfig));
    git('add', '-A');
    git('commit', '-q', '-m', 'base');
    const commit = () => {
        git('add', '-A');
        git('commit', '-q', '-m', 'head');
        return run('bash', join(HERE, 'ci.sh'));
    };
    return { put, commit };
}

const orgDefault = JSON.parse(readFileSync(join(HERE, 'config.json'), 'utf8'));
const excludingLegacy = { ...orgDefault, exclude: [...orgDefault.exclude, { glob: 'legacy/**', reason: '시험' }] };

test('PR 이 자기 설정에 제외를 더해도 그 PR 은 기준 커밋의 설정(없으면 조직 기본)으로 검사받아 실패한다', () => {
    const r = repoWithBaseConfig(null);
    r.put('scripts/no-comments/config.json', JSON.stringify(excludingLegacy));
    r.put('legacy/z.ts', '// 새 주석\nexport const z = 1;\n');
    const res = r.commit();
    assert.equal(res.status, 1, res.stdout + res.stderr);
    assert.match(res.stdout, /조직 기본/);
    assert.match(res.stdout, /legacy\/z\.ts:1/);
});

test('기준 커밋에 이미 있는 제외 설정은 그 PR 에 적용돼 제외 경로의 주석을 통과시킨다', () => {
    const r = repoWithBaseConfig(excludingLegacy);
    r.put('legacy/z.ts', '// 새 주석\nexport const z = 1;\n');
    const res = r.commit();
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.match(res.stdout, /기준 커밋/);
});

test('기준 커밋에 설정이 있으면 PR 이 설정 파일을 지우거나 고쳐도 기준 설정이 쓰인다', () => {
    const r = repoWithBaseConfig(excludingLegacy);
    r.put('scripts/no-comments/config.json', JSON.stringify({ ...orgDefault, exclude: [] }));
    r.put('legacy/z.ts', '// 새 주석\nexport const z = 1;\n');
    const res = r.commit();
    assert.equal(res.status, 0, res.stdout + res.stderr);
});
