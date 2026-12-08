# 프론트엔드

React/Vinext 화면과 브라우저 HTTP 클라이언트만 포함합니다.

- `app/`: 페이지, 면접·로그인·모델 연결 화면
- `components/`, `hooks/`: 공용 UI
- `lib/api-client.ts`: 동일 출처의 FastAPI API를 호출하는 브라우저 전송 계층
- `lib/types.ts`: 화면에서 사용하는 요청·응답 타입
- `lib/problem-types.ts`: 공개 문제·연습 세트·목록 API의 타입
- `public/`, `vendor/`: 정적 자산과 UI 스타일 원본

사용자 인증 검증, API 키 저장, 모델 호출, 컨텍스트 압축, 평가와 데이터베이스 처리는 `../backend/`에 있습니다. 백엔드의 `modules/accounts`는 로그인·세션·선호 설정, `modules/models`는 연결·모델 선택 검증, `modules/problems`는 문제 조회, `modules/interviews`는 면접·평가를 담당합니다. 공개 API 계약을 바꿀 때는 해당 모듈의 라우터·서비스와 `lib/api-client.ts`·`lib/types.ts`를 함께 확인합니다. 세부 구조는 [백엔드 개발 안내](../backend/README.md)와 [아키텍처](../docs/architecture.md)를 참고하세요.

문제 목록과 연습 세트는 `GET /api/problems`의 `{problems, sets}`로 조회합니다. 루트 `data/`의 JSON은 백엔드가 시작할 때 SQLite에 동기화하는 시드이며, 프론트엔드가 정적으로 가져오는 문제 저장소가 아닙니다. 로딩·실패 상태를 처리하고 서버가 반환한 공개 정보만 화면에 사용합니다.

기존 면접 화면은 면접 응답의 `SessionView.problem`을 사용합니다. 서버가 면접 생성 당시 문제 버전의 공개 자료를 반환하므로, 최신 목록에 바뀐 문제를 다시 매칭해 과거 면접 지문을 덮어쓰지 않습니다.

이 프론트엔드는 API 키를 브라우저 저장소에 보관하지 않습니다. 이전 Cloudflare API 코드는 `../legacy/cloud/`에 보존하며 이 앱에서 실행하지 않습니다.

모델 선택 화면은 서버가 반환한 ChatGPT·Claude·Gemini·OpenRouter 목록을 표시합니다. OpenRouter의 `제공자/모델` 형식 ID도 그대로 보존하며, 선택한 기본 모델은 사용자 계정에 저장합니다. 연결 설정은 서버 컴퓨터의 관리자만 변경할 수 있습니다. OpenRouter API 사용량은 연결한 서버 계정에 청구됩니다.

프로젝트 루트에서 `npm run local`, `npm run lan`, `npm run build`를 사용합니다. 의존성은 루트 `package.json`과 잠금 파일에서 관리합니다. 프론트엔드 빌드 결과는 `frontend/dist/`에 생성됩니다. 개발 서버는 `/api/*` 요청을 FastAPI로 전달하며 `app/api` 경로를 두지 않습니다.
