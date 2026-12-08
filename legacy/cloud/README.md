# 이전 Cloudflare 백엔드 보관본

이 디렉터리는 FastAPI 전환 이전의 TypeScript API, AI 요청·평가 로직, D1 저장소와 마이그레이션을 보존합니다. 현재 앱에서 실행하거나 프론트엔드 번들에 포함하지 않습니다.

- `app/api/`, `lib/`: 이전 면접 API와 도메인 구현
- `db/`, `drizzle/`: 이전 D1 스키마와 변경 이력
- `worker/`, `vite.config.ts`: 이전 Cloudflare 실행 구성 보관본

이전 동작의 회귀 검증을 위해 루트의 TypeScript 테스트 일부가 이 코드를 직접 참조합니다. 보관된 Vite 설정은 현재 개발 서버의 설정이 아니며, 그대로 실행하는 배포 구성이 아닙니다. 운영 코드의 변경은 `backend/`와 `frontend/`에서 진행합니다.
