# 백엔드 개발 안내

Python/FastAPI 백엔드는 사용자 계정, 모델 연결, 문제, 면접을 `modules/` 아래의 도메인별 모듈로 나눕니다. 각 모듈 안에서 HTTP 처리, 유스케이스, 저장·외부 통신을 분리합니다. 전체 실행·인증 경계는 [아키텍처](../docs/architecture.md), AI 입력·압축·평가는 [AI 엔지니어링](../docs/ai-engineering.md)을 참고하세요.

## 실행과 테스트

명령은 `backend/`가 아닌 프로젝트 루트(`package.json`이 있는 폴더)에서 실행합니다. Python 3.11 이상, Node.js 22.18 이상이 필요합니다. macOS·Linux 또는 Windows의 WSL2 Linux 터미널을 사용하며 네이티브 Windows 실행은 지원하지 않습니다. 설치 절차와 실제 검증 환경은 [루트 README](../README.md#설치-및-실행)를 참고하세요.

```sh
npm ci
npm run backend:setup
npm run local
```

로컬 실행 스크립트가 프론트엔드, FastAPI, ChatGPT 연결 프로세스를 함께 관리합니다. [앱](http://127.0.0.1:5173)에서 첫 관리자 설정·로그인을 마친 뒤 [API 문서](http://127.0.0.1:5173/docs)를 확인할 수 있습니다. FastAPI의 내부 포트는 프로세스 인증으로 보호되므로 웹 프록시를 통해 접근합니다. LAN 실행·계정·제공자 연결 방법은 [루트 README](../README.md)를 따릅니다.

```sh
npm run test:backend
.venv/bin/python -m pytest backend/tests/test_architecture.py -q
```

HTTP 계약이나 로컬 실행 경계를 바꾸었다면 루트의 `npm test`, `npm run typecheck`, `npm run build`도 실행합니다. 백엔드 테스트는 임시 DB와 모의 제공자를 사용하며, 테스트 통과를 실제 제공자 계정의 추론 성공으로 해석하지 않습니다. 확인한 실제 모델 호출과 전체 테스트 결과는 [루트 검증 기록](../README.md#검증)에 구분해 기록합니다.

## 먼저 찾을 모듈

| 변경할 기능 | 시작 위치 | 담당 범위 |
| --- | --- | --- |
| 가입·로그인·세션·선호 설정·관리자 초기 설정 | `modules/accounts/` | 계정 인증, 세션, 역할, 사용자·선호 모델 저장 |
| 제공자 연결·모델 목록·선택 검증 | `modules/models/` | 사용 가능한 모델 결정, 연결 관리, 모델 실행 계약과 어댑터 |
| 문제 목록·연습 세트·문제 버전·시드 | `modules/problems/` | DB의 공개·서버 전용 문제 자료 조회, JSON 시드 동기화 |
| 면접 생성·답변·설계 저장·종료 | `modules/interviews/` | 면접 유스케이스, 소유권, 버전 충돌, AI 작업 조정과 저장 |
| 질문 입력·압축·평가 규칙 | `modules/interviews/domain/` | 순수 상태 계산, 컨텍스트 구성, 요약·평가 수용 규칙 |
| 앱 조립·공통 HTTP·경로·DB 이전 | `app.py`, `core/` | 실행 환경과 모듈 연결, 공통 오류·전송 규칙 |

```text
backend/
├── main.py                     # Uvicorn 진입점
├── migrate.py                  # DB 이전 CLI 진입점
├── app.py                      # 저장소·서비스·어댑터 조립, 라우터 등록
├── core/                       # 오류·HTTP·JSON·공통 검증·경로·이전
├── modules/
│   ├── accounts/
│   ├── models/
│   │   └── adapters/           # ChatGPT 및 네이티브 제공자 연동
│   ├── problems/
│   └── interviews/
│       └── domain/             # session·context·prompts·report·lifecycle·validation
└── tests/                      # 규칙·유스케이스·저장소·HTTP·의존 경계
```

## 모듈 내부의 책임

기능 모듈의 기본 경계는 `router.py`, `service.py`, `ports.py`입니다. 요청 의존성은 `dependencies.py`에서 가져오고, 저장소·어댑터·별도 도메인 파일은 필요한 역할에 맞게 둡니다. 모든 모듈에 같은 수의 파일이나 빈 도메인 클래스를 만들 필요는 없습니다.

| 파일 | 넣을 코드 | 의존 경계 |
| --- | --- | --- |
| `router.py` | `APIRouter`, 요청 읽기, 서비스 호출, 응답·쿠키 처리 | `Depends`로 서비스·현재 사용자를 받고 저장소·제공자를 직접 호출하지 않음 |
| `dependencies.py` | 요청에 필요한 서비스와 인증 의존성 반환 | FastAPI와 앱에 조립된 인스턴스를 잇는 위치 |
| `service.py` | 유스케이스, 권한과 순서, 도메인 계산·저장·모델 작업 조정 | 저장소·외부 기능은 `ports.py`의 `Protocol` 계약에 의존 |
| `ports.py` | 서비스가 요구하는 메서드와 타입의 계약 | 구체적인 SQLite·HTTP 클라이언트·FastAPI에 의존하지 않음 |
| `repository.py` | SQLite 조회·갱신·트랜잭션 | 저장 형식을 다루며 HTTP 응답을 만들지 않음 |
| `adapters/` | 제공자 인증·모델 목록·요청·응답·오류 변환 | 외부 API 차이를 모델 계약 안으로 변환 |
| `domain/` | 상태 전이, 제한, 입력 구성, 요약·평가 검증 | DB·HTTP·시드 파일 I/O 없이 전달받은 자료로 계산 |

`APIRouter`는 모듈의 HTTP 경로를 모으고 `app.py`에서 앱에 등록합니다. `Depends`는 요청 처리에 필요한 서비스와 사용자 정보를 전달합니다. 모듈 분리 방식과 의존성 주입의 FastAPI 동작은 [여러 파일로 구성하기](https://fastapi.tiangolo.com/tutorial/bigger-applications/)와 [의존성 문서](https://fastapi.tiangolo.com/tutorial/dependencies/)를 참고하세요. `Protocol`은 이 앱이 선택한 Python 계약 방식이며 FastAPI가 요구하는 폴더 규칙은 아닙니다.

```mermaid
flowchart LR
    App[app.py: 구체 구현 조립] --> Router[router.py]
    App --> Impl[repository.py / adapters]
    Deps[dependencies.py] -->|Depends| Router
    Router --> Service[service.py]
    Service --> Domain[interviews/domain]
    Service --> Port[ports.py: Protocol]
    Impl -. 계약 구현 .-> Port
```

서비스가 필요로 하는 기능을 계약으로 표현하고, 실제 객체 선택은 `app.py`에서 합니다. 따라서 서비스 테스트는 API 키나 실제 HTTP 서버 없이 대역을 주입할 수 있습니다. 다른 모듈의 DB 테이블이나 제공자 구현을 라우터에서 직접 사용해 이 경계를 우회하지 않습니다.

면접에서 모델을 호출할 때는 `interviews/requests.py`의 `InterviewRequests`가 문제 버전을 조회하고 도메인 프롬프트 함수를 사용해 요청을 만듭니다. `models/ports.py`의 `GenerationRequest`는 `payload`, `selection`, `output_limit`을 전달하며 `OutputPolicy`가 출력 길이·JSON 처리 정책을 표현합니다. 모델 어댑터는 이 요청 계약을 처리하고 면접 레코드나 세션 클래스를 가져오지 않습니다.

문제 조회는 `ProblemService`와 `ProblemRepository` 계약으로 연결하며 `problems/repository.py`의 `SQLiteProblemRepository`가 DB에서 읽습니다. JSON 파일 I/O는 `problems/seeds.py`에 둡니다. 서버 시작 시 시드를 한 트랜잭션으로 동기화하고, 이미 저장한 같은 문제 ID·버전의 내용이 달라지면 변경을 거절합니다. 문제를 수정할 때는 버전을 올려 이전 면접의 문제 조건을 보존합니다. 공개 목록·연습 세트와 모델에 필요한 서버 전용 조건을 같은 응답으로 노출하지 않도록 공개 조회 경계를 유지합니다.

문제를 추가할 때는 `data/problems.public.json`과 `data/problems.server.json`을 함께 수정하고, 연습 세트에 포함하려면 `data/problem-sets.public.json`의 `problem_ids`를 갱신합니다. 현재 목록·표시 순서와 세트는 시작 시 시드를 기준으로 동기화하며, 목록에서 빠진 문제의 과거 버전도 기존 면접 조회를 위해 남깁니다.

면접 응답의 `SessionView.problem`은 세션에 고정한 문제 버전으로 조회합니다. 현재 카탈로그에서 같은 문제를 수정하거나 제거하더라도 기존 면접의 화면·프롬프트는 보존한 버전을 사용합니다. DB 이전 CLI는 루트에서 `npm run db:local`로 실행하며, 구체 저장소를 조립하는 진입점은 `backend/migrate.py`입니다. 공통 이전 로직이 기능 모듈을 역으로 가져오지 않도록 분리합니다.

선호 모델 변경은 계정 모듈의 유스케이스입니다. 모델 선택 계약으로 사용 가능한 선택인지 확인한 뒤 계정 저장소에 기록합니다. 면접 시작도 같은 선택 검증을 거친 모델을 세션에 고정합니다. 따라서 제공자 연결을 바꾸는 작업과 사용자의 기본 모델을 바꾸는 작업을 서로 다른 책임으로 유지합니다.

`core/`에는 여러 모듈이 공유하는 기술적 기능을 둡니다. 로그인 정책, 모델 선택 규칙, 면접 점수 계산처럼 소유 모듈이 분명한 기능은 해당 모듈에 남깁니다. 문제 시드 파일 읽기는 `problems/seeds.py`에서 처리하며 순수 면접 도메인에서 파일 경로를 찾아 읽지 않습니다.

## 문제 시드와 버전 수정

JSON은 편집하는 원본이고 SQLite는 실행 중의 조회 저장소입니다. 파일을 바꾼 것만으로 실행 중인 앱의 목록이 즉시 바뀌지는 않으며, 서버를 다시 시작할 때 검증과 동기화를 수행합니다.

예를 들어 `rate-limiter`의 공개 요구사항이나 서버용 조건을 수정하려면 다음처럼 두 시드의 버전을 함께 올립니다. 아래 표는 해당 문제에서 수정할 필드이며 나머지 필수 필드는 유지합니다.

| 파일 | 찾을 항목 | 바꿀 필드 | 변경 예 |
| --- | --- | --- | --- |
| `data/problems.public.json` | `problems` 중 `id = "rate-limiter"` | `version`과 수정할 공개 지문·범위 | `"1.0.0"` → `"1.1.0"` |
| `data/problems.server.json` | `problems` 중 `problem_id = "rate-limiter"` | `problem_version`과 수정할 서버용 조건 | `"1.0.0"` → `"1.1.0"` |
| `data/problem-sets.public.json` | 이 문제를 포함한 세트 | 구성·순서를 바꿀 때 `problem_ids` | 버전 변경만으로는 ID 변경이 필요하지 않음 |

1. 공개·서버 시드가 같은 문제 ID와 버전을 가리키도록 수정합니다. 서버용 조건만 바꾸는 경우에도 두 버전을 함께 올립니다.
2. 기존 서버를 종료하고 루트에서 `npm run local` 또는 사용하던 `npm run lan`을 다시 실행합니다.
3. 서버는 자료 검증 후 새 버전을 저장하고 활성 목록·세트를 하나의 트랜잭션으로 갱신합니다. 같은 ID·버전의 내용 변경, 공개·서버 버전 불일치, 존재하지 않는 세트 구성 문제는 거절합니다.
4. 로그인한 화면에서 새 지문·세트를 확인합니다. 새 면접은 활성 버전 `1.1.0`, 기존 면접은 DB에 보존된 `1.0.0`을 사용하며 `SessionView.problem`도 해당 버전을 반환합니다.

버전을 그대로 두고 내용을 덮어쓰려다 동기화가 거절되면 시드를 되돌리거나 올바른 새 버전을 지정합니다. 동기화 실패 시 기존 카탈로그 갱신은 롤백됩니다. 과거 버전 행을 지우거나 DB를 초기화해 이 보호를 우회하면 기존 면접의 자료를 잃을 수 있습니다.

## 기능을 추가하는 순서

1. 위 표에서 소유 모듈을 정하고 기존 유스케이스에 속하는지 확인합니다.
2. 상태 계산이나 검증 규칙을 먼저 분리합니다. 면접 규칙은 외부 I/O 없이 테스트할 수 있어야 합니다.
3. 새로운 저장·외부 기능이 필요하면 소비 서비스의 계약을 정의하고 저장소나 어댑터가 이를 구현하게 합니다.
4. 서비스에서 권한·실행 순서를 조정한 뒤 라우터에 HTTP 입력·출력을 연결합니다. 구체 구현 조립은 `app.py`, 요청 의존성은 `dependencies.py`에 둡니다.
5. 해당 모듈의 실패 경로와 HTTP 계약을 확인하고 구조 검사를 실행합니다. 공개 응답이 바뀌면 프론트엔드의 타입·클라이언트도 함께 맞춥니다.

모델을 추가할 때는 면접의 고정 모델, 사용량, 구조화 출력 검증, 불확실한 외부 호출의 재시도 정책을 유지해야 합니다. 제공자별 차이는 `models/adapters/`에서 처리하고 압축·평가의 수용 규칙은 `interviews/domain/`에 남깁니다.

## 검토할 경계

- 라우터가 저장소·외부 제공자를 직접 생성하거나 호출하지 않는가.
- 서비스가 구체적인 DB·HTTP 구현 대신 필요한 `Protocol`에 의존하는가.
- 도메인이 문제 자료를 입력으로 받고 파일·네트워크·DB를 직접 읽지 않는가.
- 모델 응답을 적용하기 전에 작업·소유자·버전과 근거를 검증하는가.
- 키·토큰·서버 전용 문제 조건이 응답이나 프론트 번들에 들어가지 않는가.

`tests/test_architecture.py`는 실제 모듈 소스를 순회하고 기본 파일이 비어 있지 않은지 확인합니다. 새로 추가한 모듈도 검사하며, 의존성 위반 예제를 검사기에 넣어 차단되는지도 확인합니다. 모듈의 `app.state` 접근은 `dependencies.py`로 제한하고, 모델 모듈이 면접·문제 구현을 역으로 가져오지 못하게 합니다. 이 의존성 검사와 기능 테스트는 함께 사용합니다. import 검사만으로 데이터 유출이나 모델 판단의 정확성이 증명되지는 않습니다.
