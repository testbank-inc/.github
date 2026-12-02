# .github

조직 공통 이슈 템플릿·규약 문서·재사용 워크플로를 둔다.

## 「새 주석 금지」 체크가 안 돌아서 PR 이 막혔다면

기본 브랜치로 가는 PR 은 「새 주석 금지」 체크가 필수다. 새 레포나 호출 파일이 없는 레포는 체크가 생기지 않아 머지가 막힌다. 아래 한 파일을 기본 브랜치에 넣는다.

1. 레포의 `Actions` 탭 → `New workflow` → 「새 주석 금지」(조직 템플릿)을 고르거나, `workflow-templates/no-comments.yml` 을 `.github/workflows/no-comments.yml` 로 복사한다.
2. `uses: testbank-inc/.github/.github/workflows/no-comments.yml@main` 의 `main` 을 이 레포 최신 커밋 SHA 로 바꿔 고정한다.
3. 이 파일을 넣는 PR 자체는 같은 이유로 막힐 수 있다. 오너(관리자)에게 머지를 요청한다.

검사기와 설정은 [`no-comments/`](no-comments/README.md) 에 있다. 검사 로직은 이 레포에 한 곳뿐이라, 레포마다 파일을 고칠 일은 없다.
