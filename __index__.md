---
type: meta
---

gemini-mcp-bridge에서 AI가 지킬 것과 목록. 사람이 읽는 설명: `README.md`.

- 고친 뒤 확인: `npm run check` (타입, lint, 단위 테스트), `npm run e2e` (Chromium에서 Gemini 페이지와 다른 채팅 페이지의 흉내를 상대로).
    - 진짜 gemini.google.com(로그아웃): `npm run e2e:live`.
    - Gemini에 주는 지시의 말을 바꾼 뒤: `node e2e/obey.ts` (모델마다 얼마나 따르는지).
    - `edit_file`을 바꾼 뒤: `node e2e/edit.ts`.
    - 페이지에서 읽는 것을 바꾼 뒤: `node scripts/build.mjs --test` 뒤 `node e2e/tick-cost.ts` (긴 대화에서 틱마다 드는 시간).
- 다루는 데이터를 바꾸면 `PRIVACY.md`를 맞춤.
- 동작을 바꾸면 README의 그 설명(Install, Options, Limits, Safety)을 맞춤.
- 릴리스: `package.json`의 버전(빌드가 manifest에 씀)을 올리고 그 버전의 태그를 push → workflow가 zip을 빌드·attest하고 릴리스를 만듦.

목록:

- `src/`: 확장 코드 (`background/`, `content/`: 채팅 페이지에 붙는 쪽, `options/`, `shared/`).
- `static/`: 확장의 manifest, 아이콘, 옵션 페이지, 번역.
- `scripts/`: 빌드, zip, 아이콘 만들기.
- `e2e/`: 브라우저 시험과 모델별 측정.
- `store/`: Chrome 웹 스토어에 올릴 때 쓸 글·스크린샷·타일 (아직 올리지 않음).
- `README.md`, `PRIVACY.md`, `LICENSE`.
- `package.json`, `package-lock.json`, `tsconfig.json`, `eslint.config.mjs`: 빌드·검사 설정.
