# .github

조직 공통 이슈 템플릿·규약 문서·조직 필수 워크플로를 둔다.

## 새 주석 금지 (조직 필수 워크플로)

모든 비공개 레포의 기본 브랜치로 가는 PR 에서 `.github/workflows/no-comments-required.yml` 이 자동으로 돈다. 체크 이름은 「새 주석 금지」이고, PR 이 새로 추가한 줄의 주석만 막는다. 레포마다 파일을 둘 필요가 없다. 검사기와 기본 설정은 [`no-comments/`](no-comments/README.md) 에 있다.

조직 ruleset `no-comments-required` 가 이 워크플로를 **특정 커밋 SHA 로 고정**해서 건다. 그래서 이 레포 `main` 에 무엇이 머지돼도 조직 전체 CI 에 자동으로 퍼지지 않는다.

### 검사기를 바꿀 때

1. `no-comments/` 나 워크플로를 고친 PR 을 만들고, 검사기 자체 시험(`node --test no-comments/no-comments.test.mjs no-comments/ci.test.mjs`) 결과를 PR 본문에 적는다. 이 레포는 공개라 자체 CI 가 없다.
2. PR 을 머지하고 머지 커밋 SHA 를 적어 둔다(`git rev-parse origin/main`).
3. 관리자가 조직 ruleset `no-comments-required` 의 `workflows[0].sha` 를 그 SHA 로 바꾼다.

   ```bash
   gh api orgs/testbank-inc/rulesets --jq '.[]|select(.name=="no-comments-required")|.id'
   gh api -X PUT orgs/testbank-inc/rulesets/<id> --input <수정한 ruleset JSON>
   ```

   SHA 를 갱신하기 전까지는 이전 판이 계속 돈다.

### 막혔을 때

- 「새 주석 금지」 체크가 실패했다: PR 로그에 줄 번호와 주석이 나온다. 주석을 지운다. 동작에 필요한 표시(`eslint-disable`, `@ts-expect-error` 등)는 허용 목록이 이미 받는다. 레포에 `scripts/no-comments/config.json` 이 있으면 그 설정이 조직 기본을 대신한다. 단 **PR 이 고치는 설정은 그 PR 에 적용되지 않는다** — 검사는 기준(base) 커밋의 설정으로 한다. 제외·예외를 더하는 PR 은 리뷰를 거쳐 머지된 뒤의 PR 부터 효력이 있다.
- 모든 PR 이 `Required workflows … not satisfied` 로 막혔다: 조직 필수 워크플로 기능이 멈춘 것이다. 관리자가 ruleset 을 끈다(`gh api -X PUT orgs/testbank-inc/rulesets/<id> -f enforcement=disabled`).
