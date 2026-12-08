# 설계면접 아키텍처

현재 실행 대상은 React/Vinext 프론트엔드와 Python/FastAPI 백엔드다. SQLite에 계정·선호 설정·면접 기록을 저장하고, 서버에서 관리하는 제공자 연결로 모델을 호출한다. AI 입력·압축·평가의 세부 규칙은 [AI 엔지니어링 문서](ai-engineering.md), 제품과 구현 의도는 [포트폴리오 문서](portfolio.md)에 설명한다.

## 소스 구조

프로젝트 루트는 `app/`이며 실행 명령과 의존성은 이 루트에서 관리한다.

```text
app/
├── frontend/
│   ├── app/                    # 페이지와 면접·계정·모델 연결 화면
│   ├── components/             # 공용 UI 컴포넌트
│   ├── lib/                    # API 클라이언트·브라우저 타입·유틸리티
│   └── public/                 # 정적 자산
├── backend/
│   ├── main.py                 # Uvicorn 진입점
│   ├── migrate.py              # DB 이전 CLI 진입점
│   ├── app.py                  # 구체 구현 조립·라우터 등록·앱 수명
│   ├── core/                   # 공통 오류·HTTP·JSON·검증·경로·DB 이전
│   ├── modules/
│   │   ├── accounts/           # 계정·세션·선호 설정·초기 관리자 설정
│   │   ├── models/             # 제공자 연결·모델 목록·선택 검증
│   │   │   └── adapters/       # ChatGPT·Claude·Gemini·OpenRouter 연동
│   │   ├── problems/           # 문제·세트 DB 조회와 JSON 시드 동기화
│   │   └── interviews/         # 면접 유스케이스·AI 작업·저장
│   │       └── domain/         # 면접 상태·입력 구성·압축·평가 규칙
│   └── tests/                  # 도메인·서비스·API·저장소·계층 테스트
├── scripts/local/              # OAuth·스트림·LAN·FastAPI 프로세스 연결
├── data/                       # 공개 문제·연습 세트·서버 전용 조건의 JSON 시드
├── docs/                       # 설계 및 포트폴리오 문서
└── legacy/cloud/               # 이전 Cloudflare API·D1 소스 보관
```

`frontend/`에는 모델 호출, 비밀키 저장, 인증 판정, 평가 로직을 두지 않는다. `frontend/app/api`를 두지 않고 `/api/*` 요청을 FastAPI로 보낸다. 문제 목록과 연습 세트도 공개 API로 조회하며 서버 전용 조건을 포함하지 않는다.

`legacy/cloud/`는 이전 소스를 보관하기 위한 경로다. 현재 로컬 앱의 API 처리에 사용하지 않으며, FastAPI가 중단되어도 예전 API로 자동 전환하지 않는다. 기존 호스팅 배포가 새 로컬 구현으로 자동 갱신되는 것도 아니다.

## 도메인별 모듈과 내부 계층

기능 변경에 필요한 파일을 가까이 두기 위해 `accounts`, `models`, `problems`, `interviews`로 모듈을 나눈다. 각 모듈 내부의 파일은 HTTP, 유스케이스, 계약, 저장·외부 통신의 책임을 구분한다. 모듈은 하나의 FastAPI 앱 안에서 실행하며 별도 배포 서비스가 아니다.

| 계층 | 대표 파일 | 책임 |
| --- | --- | --- |
| 진입점 | `backend/main.py` | 애플리케이션 팩토리 호출 |
| 조립 | `backend/app.py` | 저장소·서비스·어댑터 생성, 의존성 연결, 라우터 등록 |
| HTTP | 각 모듈의 `router.py`, `dependencies.py` | 요청·응답·쿠키, `APIRouter`, `Depends` 기반 서비스·사용자 주입 |
| 서비스 | 각 모듈의 `service.py`, 면접 작업 처리 | 계정·면접 유스케이스, 권한·모델 선택, 작업 실행 조정 |
| 계약 | 각 모듈의 `ports.py` | 서비스가 요구하는 저장소·외부 기능의 `Protocol` |
| 도메인 | `modules/interviews/domain/`의 `session.py`, `context.py`, `lifecycle.py`, `report.py`, `prompts.py`, `validation.py` | 상태 전이, 시간·호출 제한, 컨텍스트 구성, 요약과 리포트 수용 규칙 |
| 저장소 | 각 모듈의 `repository.py` | 계정·세션·선호 설정·면접·문제·세트의 SQLite 저장과 조회 |
| 시드 읽기 | `modules/problems/seeds.py` | JSON 파일 읽기와 문제·세트의 초기 자료 제공 |
| 어댑터 | `modules/models/adapters/chatgpt.py`, `providers.py` | ChatGPT·Claude·Gemini·OpenRouter 통신과 스키마·사용량·오류 변환 |
| 공통 기반 | `core/` | 오류, HTTP·JSON 처리, 공통 검증, 경로와 기존 DB 이전 |

`app.py`가 구체적인 저장소·서비스·어댑터를 조립한다. 라우터는 서비스를 호출하며 저장소나 제공자에 직접 접근하지 않는다. 서비스는 `Protocol` 계약에 의존하므로 테스트에서 저장소·모델 실행 대역을 주입할 수 있다. 면접 도메인은 웹 요청, 외부 통신, DB와 시드 파일 읽기 없이 전달받은 문제 자료·입력·상태로 결과를 계산한다.

모듈 라우터를 앱에 포함하는 방식과 요청 의존성 선언은 FastAPI의 [여러 파일 구성](https://fastapi.tiangolo.com/tutorial/bigger-applications/)과 [의존성 주입](https://fastapi.tiangolo.com/tutorial/dependencies/)을 사용한다. 도메인별 폴더와 `Protocol` 계약은 이 프로젝트의 설계 선택이며 프레임워크의 필수 구조는 아니다.

```mermaid
flowchart TD
    Root[app.py: 구체 구현 조립] --> Routes[모듈별 APIRouter]
    Root --> S[서비스 인스턴스]
    Root --> R[저장소 인스턴스]
    Root --> A[제공자 어댑터 인스턴스]
    Dependencies[dependencies.py: Depends] --> Routes
    Routes --> S
    S --> D[도메인 규칙]
    S --> Ports[ports.py: Protocol 계약]
    R -. 계약 구현 .-> Ports
    A -. 계약 구현 .-> Ports
    R --> SQLite[(SQLite)]
    A --> External[외부 모델 API]
```

계층 경계는 폴더 이름만으로 유지하지 않는다. `backend/tests/test_architecture.py`가 실제 모듈 소스의 Python import를 검사한다. 도메인에서 HTTP·DB·파일 읽기로 넘어가는 의존, 서비스에서 구체적인 저장소·제공자 구현을 가져오는 의존, 라우터에서 저장소·어댑터를 직접 사용하는 의존을 제한한다. 모델 모듈이 면접·문제 구현을 역으로 가져오지 못하게 하고, 모듈의 `app.state` 접근은 `dependencies.py`에 둔다. 기본 파일·소스가 비어 있는 검사와 금지된 의존의 예제도 확인해 코드 이동 후 검사할 파일이 없어 통과하는 상황을 막는다. 실제 실행 규칙은 기능 테스트로 함께 확인한다. 개발 시 파일 선택과 변경 순서는 [백엔드 개발 안내](../backend/README.md)에 설명한다.

## 실행과 통신

```mermaid
flowchart LR
    Local[서버 브라우저] --> Web[127.0.0.1:5173 웹 서버]
    Remote[LAN 브라우저] --> Gate[사설 IP:5174 접속 게이트웨이]
    Gate --> Web
    Web -->|인증된 내부 프록시| API[127.0.0.1:8000 FastAPI]
    API --> DB[(SQLite)]
    API --> Native[Claude·Gemini·OpenRouter 어댑터]
    API -->|내부 비밀 값| Bridge[ChatGPT 연결 서버]
    Bridge --> GPT[Responses API]
```

FastAPI 포트는 루프백에만 바인딩한다. 프록시는 내부 비밀 값으로 백엔드를 인증하고, 시작 시 HMAC 챌린지로 기대한 프로세스인지 확인한 다음 요청을 전달한다. 백엔드 프로세스가 끝나면 연결을 중단하고 실패를 반환한다.

Node의 로컬 연결 코드는 프론트의 비즈니스 API가 아니다. ChatGPT 로그인·스트림, 브라우저와 FastAPI 사이의 프록시, 로컬 프로세스 수명, LAN 진입 경로를 처리한다. 면접 상태·사용자 소유권·평가 점수는 Python 백엔드가 결정한다.

현재 LAN 경로는 HTTP다. 접속 코드와 출처 검사, 경로 제한이 있어도 전송 암호화를 제공하는 것은 아니다. 신뢰하는 로컬 환경을 넘어 운영하려면 HTTPS를 포함한 배포 경계를 별도로 구성해야 한다.

## 사용자 인증과 모델 연결

| 경계 | 식별하는 대상 | 사용 목적 |
| --- | --- | --- |
| LAN 접속 코드 | 서버가 허용한 내부 네트워크 접속 | 로컬 앱 진입 제한 |
| 애플리케이션 계정·세션 | 설계면접의 사용자 | 기록 소유권, 모델 선호 설정, 관리자 역할 |
| 제공자 자격 증명 | 서버가 연결한 AI 제공자 계정 | 모델 목록 조회와 추론 |
| 내부 프록시 비밀 값 | 로컬 웹 프로세스와 FastAPI | 외부에서 백엔드 내부 경로 직접 사용 방지 |

첫 관리자 계정은 서버 브라우저에서 생성한다. 초기 설정과 기존 단일 사용자 기록의 소유권 변경은 같은 트랜잭션으로 수행한다. 그 뒤의 회원가입은 일반 사용자 계정을 생성한다. 기존 사용자 기록의 이관은 초기 관리자 설정을 완료할 때 실행되며, 문서를 작성하거나 서버를 켰다는 이유만으로 특정 새 계정에 자동 귀속시키지 않는다.

비밀번호는 salt를 포함한 scrypt 해시로 저장한다. 임의 세션 토큰은 `HttpOnly`, `SameSite=Lax`, 7일 만료 쿠키로 전달하고 DB에는 SHA-256 해시만 보관한다. 사용자는 자신의 면접에만 접근한다. 모델 선호 설정도 사용자 행에 저장하므로 브라우저와 별도로 계정에 귀속된다.

제공자 연결·해제는 관리자이면서 서버 컴퓨터에서 접속한 경우에만 허용한다. 일반 사용자는 서버의 Claude·Gemini·OpenRouter API 모델을 선택한다. 개인 ChatGPT 플랜은 연결한 관리자 본인의 사용에 한정한다. 동일한 UI에서 모델을 고르더라도 플랜 사용과 제공자 API 과금은 서로 다른 실행 경로다. OpenRouter를 선택한 경우에는 OpenRouter가 실제 추론 제공자로 전달하는 집계 경로를 사용한다.

## 주요 HTTP 계약

| 경로 | 역할 |
| --- | --- |
| `GET /api/auth/session` | 현재 계정, 최초 설정 필요 여부 확인 |
| `POST /api/auth/setup` | 최초 관리자 생성과 기존 기록 이관 |
| `POST /api/auth/register` | 일반 사용자 회원가입 |
| `POST /api/auth/login`, `/logout` | 앱 세션 생성·종료 |
| `GET /api/problems` | 공개 문제 목록과 연습 세트 `{problems, sets}` 조회 |
| `GET /api/models` | 현재 계정이 선택할 수 있는 모델과 선호 설정 조회 |
| `POST /api/preferences` | 사용자 모델 선호 설정 저장 |
| `POST`, `DELETE /api/providers/{provider}` | 서버 관리자의 제공자 키 연결·해제 |
| `GET`, `POST /api/interviews` | 자기 면접 목록 조회·새 면접 생성 |
| `GET`, `POST`, `DELETE /api/interviews/{id}` | 소유한 면접 조회·변경·삭제 |

면접 생성 시 선택한 `{provider, id}`를 기록한다. 같은 생성 요청 ID를 다른 문제나 모델로 재사용하면 거절한다. 저장된 선호 모델이 현재 목록에서 사라졌다면 안내와 함께 현재 연결된 선택지를 표시하므로 시작 전에 선택값을 확인할 수 있다. 이미 생성한 면접의 모델을 선호 설정 변경으로 뒤바꾸지 않는다.

문제 모듈의 `ProblemService`는 `ProblemRepository` 계약으로 자료를 조회하며, `SQLiteProblemRepository`가 DB를 읽는다. 공개 응답에는 문제 목록과 `problem_ids`로 묶은 연습 세트만 포함한다. 서버 전용 문제 조건은 면접 요청 작성 과정에서 사용한다. `interviews/requests.py`의 `InterviewRequests`가 문제 버전을 조회해 도메인 프롬프트를 구성하고 `GenerationRequest`로 모델 어댑터에 전달한다. 어댑터는 면접 세션 내부 구조에 의존하지 않는다.

JSON은 배포에 포함하는 원본 시드다. `modules/problems/seeds.py`가 파일을 읽고 서버 시작 시 SQLite에 한 트랜잭션으로 동기화한다. 같은 `(problem_id, version)`의 내용을 바꾸면 거절하며 수정할 때는 버전을 올린다. 이전 문제 버전을 삭제하지 않아 기존 면접이 시작 당시 조건을 계속 조회할 수 있다. 프론트엔드는 시드 파일을 직접 가져오지 않고 DB에 동기화된 공개 목록·세트를 API로 읽는다. 면접 응답의 `SessionView.problem`에도 고정 버전의 공개 문제를 담으므로 과거 면접 화면이 현재 카탈로그 변경에 따라 바뀌지 않는다.

## 데이터와 작업 수명

| 데이터 | 저장 위치·형식 | 중요한 규칙 |
| --- | --- | --- |
| 사용자 | SQLite `users` | 비밀번호 해시·역할·모델 선호 설정 |
| 로그인 세션 | SQLite `auth_sessions` | 원본 토큰 대신 해시, 만료·로그아웃 |
| 면접 | SQLite `interviews` | 소유자·버전과 크기가 제한된 JSON 상태 |
| 일별 시작 횟수 | SQLite `daily_usage` | 계정과 UTC 날짜 기준, 면접 삭제로 복구되지 않음 |
| 문제 버전 | SQLite `problem_versions` | 문제 ID·버전별 공개·서버 전용 조건, 같은 버전의 내용 불변 |
| 현재 문제 목록 | SQLite `problem_catalog` | 문제별 활성 버전과 표시 순서 |
| 연습 세트 | SQLite `problem_sets` | 공개 세트 자료와 표시 순서 |
| ChatGPT 연결 | 서버 `.local-chatgpt/` | 앱 전용 OAuth, 브라우저에 토큰 반환하지 않음 |
| 제공자 키·작업 결과 | 서버 `.local-backend/providers/` | 0700 디렉터리·0600 파일, 키와 작업 결과의 분리 |

면접 JSON에는 발언, 설계 버전, 단계, AI 작업, 사용량, 요약과 평가가 포함된다. 변경은 소유자와 버전을 조건으로 갱신한다. API 요청의 `requestId`와 본문 해시는 재전송을 식별하고, AI 작업 ID는 늦게 도착한 결과가 다른 작업에 섞이지 않게 한다.

모델 호출은 HTTP 요청 수명과 분리해 처리하고 화면은 상태를 조회한다. 공급자 결과를 면접에 반영한 뒤 임시 결과를 정리한다. 재시작·취소·접수 불확실성을 정상 완료로 가장하지 않으며, 불확실한 외부 호출을 자동으로 반복하지 않는다.

## 구조 검증과 확장 기준

프론트엔드 타입 검사와 빌드, 백엔드 계층 의존성 검사, 인증·소유권·모델 선택 API 테스트, 저장소·AI 작업 테스트를 함께 실행한다. 최신 검증 결과와 실행 명령은 [README](../README.md)를 기준으로 한다.

현재는 단일 로컬 서버에 적합한 구조다. SQLite를 선택했다고 다중 서버 간 동시성이나 분산 작업 처리가 구현된 것은 아니다. 향후 배포 확장 시에는 HTTPS·비밀 관리·계정 복구를 먼저 정하고, 실제 부하와 복구 요구를 측정한 뒤 외부 DB·작업 큐·관측 도구 도입을 판단한다.
