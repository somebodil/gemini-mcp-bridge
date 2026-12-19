---
type: meta
---

gemini-mcp-bridge에서 AI가 지킬 것과 목록. 사람이 읽는 설명: `README.md`.

- 고친 뒤 확인: `npm run check`, `npm run e2e` (진짜 gemini.google.com, 로그아웃: `npm run e2e:live`).
    - 바꾼 것마다: Gemini에 주는 지시의 말은 `node e2e/obey.ts`, `edit_file`은 `node e2e/edit.ts`, 페이지에서 읽는 것은 `node scripts/build.mjs --test` 뒤 `node e2e/tick-cost.ts`.
- 동작을 바꾸면 README의 그 설명, 다루는 데이터면 `PRIVACY.md`도 맞춤.
- 릴리스: `package.json`의 버전(빌드가 manifest에 씀)을 올리고 그 버전의 태그를 push → workflow가 zip과 릴리스.

목록:

- `src/`: 확장 코드 (`background/`, `content/`: 채팅 페이지에 붙는 쪽, `options/`, `shared/`).
- `static/`: 확장의 manifest, 아이콘, 옵션 페이지, 번역.
- `scripts/`: 빌드, zip, 아이콘 만들기.
- `e2e/`: 브라우저 시험과 모델별 측정.
- `store/`: Chrome 웹 스토어에 올릴 때 쓸 글·스크린샷·타일.
- `README.md`, `PRIVACY.md`, `LICENSE`.
- `package.json`, `package-lock.json`, `tsconfig.json`, `eslint.config.mjs`: 빌드·검사 설정.
