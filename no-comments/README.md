# no-comments

조직 필수 워크플로 `.github/workflows/no-comments-required.yml` 이 돌리는 검사기다. PR 이 **새로 추가한 줄**의 주석만 막고, 옛 주석은 건드리지 않는다.

- 설정: PR 의 **기준(base) 커밋**에 `scripts/no-comments/config.json` 이 있으면 그것을, 없으면 이 폴더의 `config.json`(조직 기본)을 쓴다(`ci.sh`). PR 이 자기 설정을 고쳐도 그 PR 은 기준 설정으로 검사받는다. 허용 목록은 동작에 필요한 표시(`eslint-disable`, `@ts-expect-error`, 액션 SHA 뒤 `# v1.2.3` 등)뿐이고, 제외 목록은 생성물·vendor·마이그레이션이다.
- 예외: 인라인 `allow` 주석은 없다. 꼭 필요하면 `config.json` 의 `exceptions` 에 `path` + `pattern`(또는 `lines`) + `reason` + `expires` 를 적는다. 만료일이 지나면 검사가 실패한다.
- 로컬 실행(PR 레포 루트에서): `node <이 폴더>/check.mjs --base origin/main`
- 검사기 시험: `node --test no-comments/no-comments.test.mjs no-comments/ci.test.mjs`
- 이 폴더를 고치면 위 시험을 통과시킨 결과를 PR 본문에 적고, 머지한 뒤 ruleset 의 SHA 를 갱신해야 조직에 반영된다(루트 README 참고).
