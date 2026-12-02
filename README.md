# 차량 AI 진단 서버 (Cloudflare Workers + D1 + R2)

앱 → 서버 → PC(AI) → 서버 → 앱 흐름을 처리하는 REST API 서버입니다.

```
[앱]  ──① 차량정보+데이터 POST──▶ ┌───────────────┐
[앱]  ──② 사진 업로드 ────────▶ │ Cloudflare     │ ◀── ③ pending 세션 조회 ── [PC]
                               │ Workers (API)  │ ──▶ ④ 세션+사진 다운로드 ──▶ [PC]
                               │ D1 (DB)        │ ◀── ⑤ claim (processing)── [PC]  AI 실행
[앱]  ◀─⑦ 리포트 조회 ─────────│ R2 (사진 저장) │ ◀── ⑥ 진단결과 POST ───── [PC]
                               └───────────────┘
```

| 구성요소 | 역할 |
|---|---|
| Workers | REST API (`src/index.js`) + 관리 페이지 (`src/admin.html`, `/admin`) |
| D1 | 세션 / 사진 메타 / 진단결과 테이블 (`migrations/`) |
| R2 **또는** KV | 사진 원본 파일 저장. 현재는 **Workers KV**(`PHOTOS_KV`, 파일당 25MB) 사용. R2 활성화 후 전환 가능 (아래 참고) |

## 인증

모든 `/api/*` 요청에 헤더 `X-API-Key: <키>` 필요 (또는 `Authorization: Bearer <키>`).

| 키 | 역할 | 할 수 있는 것 |
|---|---|---|
| `APP_API_KEY` | 앱 | 세션 생성, 사진 업로드, 조회, 결과 조회, 삭제 |
| `PC_API_KEY` | PC | 세션 조회, 사진 다운로드, claim, 결과 업로드 |

키는 `wrangler secret put APP_API_KEY` / `wrangler secret put PC_API_KEY` 로 등록합니다 (코드/깃에 넣지 않음).

## API

Base URL (운영 중): **`https://vehicle-diagnosis-api.sysy019.workers.dev`**

헬스체크: `GET /api/health` (인증 불필요)

### 앱 쪽

| Method | Path | 설명 |
|---|---|---|
| `POST` | `/api/sessions` | 진단 세션 생성. body: `{"vehicle":{...}, "data":{...}, "device_id":"..."}` → `{"id":"<uuid>","status":"pending"}` |
| `POST` | `/api/sessions/:id/photos` | 사진 1장 업로드. multipart `file` 필드 **또는** raw body(`Content-Type: image/jpeg`, `X-Filename: a.jpg`) |
| `GET` | `/api/sessions/:id` | 세션 전체 (vehicle, data, photos[], result) |
| `GET` | `/api/sessions/:id/result` | 진단 리포트. 아직 없으면 `202` + `result:null` |
| `GET` | `/api/sessions?device_id=...&status=done` | 내 기기 세션 목록 |
| `DELETE` | `/api/sessions/:id` | 세션 + 사진 + 결과 삭제 |

### PC 쪽

| Method | Path | 설명 |
|---|---|---|
| `GET` | `/api/sessions?status=pending` | 처리 대기 세션 목록 (오래된 순) |
| `GET` | `/api/sessions/:id` | 세션 상세 + `photos[].url` |
| `GET` | `/api/sessions/:id/photos/:photoId` | 사진 바이너리 다운로드 |
| `POST` | `/api/sessions/:id/claim` | `pending → processing`. 이미 다른 PC가 가져갔으면 `409` |
| `POST` | `/api/sessions/:id/result` | 진단 결과 저장. body: `{"worker_id":"pc-01","result":{...자유 JSON...}}` → 세션 `done` |
| `POST` | `/api/sessions/:id/status` | `{"status":"failed"}` 등 상태 변경 |

`result` 안의 JSON 구조는 자유입니다. 예:

```json
{
  "worker_id": "pc-01",
  "result": {
    "summary": "실린더1 실화 의심",
    "severity": "high",
    "items": [{ "code": "P0301", "part": "점화코일", "action": "교체" }],
    "confidence": 0.91
  }
}
```

### 관리 페이지 (비밀번호 로그인)

`https://vehicle-diagnosis-api.sysy019.workers.dev/admin` 에서 관리자 비밀번호(`ADMIN_PASSWORD` 시크릿)로 로그인하면 진단 리스트(상태·차량번호·기간 검색), 성적서(차량 정보, 접수 데이터, 진단 결과, 사진), 인쇄/PDF 저장, 삭제, 저장 용량 현황을 볼 수 있습니다. 관리자 비밀번호는 API 키 자리에 넣으면 앱·PC 권한을 모두 가집니다 (`X-API-Key: <ADMIN_PASSWORD>`). 비밀번호 변경: `wrangler secret put ADMIN_PASSWORD`.

### 저장 용량 관리 (무료 한도 안에서 자동 운영)

| Method | Path | 설명 |
|---|---|---|
| `GET` | `/api/storage` | 현재 사용량·한도·세션 통계 (`used_mb`, `limit_mb`, `percent`, `low_water_mb` ...) |
| `POST` | `/api/storage/cleanup` | 정리 즉시 실행 (매일 12:00 KST 자동 실행되는 것과 동일) |

**정책은 용량 기준입니다. 날짜가 지났다고 지우지 않습니다.**

- **한도(high water)**: `STORAGE_LIMIT_BYTES`. 비워 두면 자동 (KV 0.9GB, R2 9GB).
- **한도를 넘으면**: 가장 오래된 세션부터(완료된 것 먼저, 그다음 대기 중인 것) 사진째 삭제해 `한도 - FREE_CHUNK_BYTES` 까지 내립니다. `FREE_CHUNK_BYTES` 를 비워 두면 한도의 1/3 → **R2 9GB 기준 약 3GB 비워 6GB로**, KV 0.9GB 기준 약 0.3GB 비움.
- **업로드 시**: 한도를 넘을 것 같으면 위 정리를 먼저 하고 저장. 그래도 공간이 없으면 `507 storage_full` (지금 업로드 중인 세션은 절대 삭제 안 함).
- **매일 정리 (Cron)**: 한도 초과 여부를 확인해 같은 방식으로 정리. `RETENTION_DAYS`, `STALE_DAYS` 에 숫자를 넣으면 날짜 기준 삭제도 추가로 동작 (기본은 꺼짐).
- 앱이 리포트를 받은 뒤 `DELETE /api/sessions/:id` 를 호출하면 공간이 더 오래 유지됩니다.
- 앱에서 사진을 업로드 전에 **리사이즈(긴 변 1600px, JPEG 품질 80 정도, 장당 200~400KB)** 하면 1GB로도 수천 건을 보관할 수 있습니다.

### 세션 상태

`pending`(앱 업로드 완료) → `processing`(PC가 claim) → `done`(결과 저장) / `failed`

## 예제 (curl)

```bash
API=https://vehicle-diagnosis-api.sysy019.workers.dev
APP="X-API-Key: <APP_API_KEY>"
PC="X-API-Key: <PC_API_KEY>"

# 앱: 세션 생성
curl -H "$APP" -H "content-type: application/json" \
  -d '{"vehicle":{"plate":"12가3456","model":"Sonata"},"data":{"obd":{"P0301":"misfire"}},"device_id":"phone-01"}' \
  $API/api/sessions
# → {"id":"<ID>", ...}

# 앱: 사진 업로드
curl -H "$APP" -F "file=@engine.jpg" $API/api/sessions/<ID>/photos

# PC: 대기 세션 가져오기 → claim → 사진 다운로드
curl -H "$PC" "$API/api/sessions?status=pending"
curl -H "$PC" -X POST $API/api/sessions/<ID>/claim
curl -H "$PC" -o engine.jpg $API/api/sessions/<ID>/photos/<PHOTO_ID>

# PC: 결과 업로드
curl -H "$PC" -H "content-type: application/json" \
  -d '{"worker_id":"pc-01","result":{"summary":"...","items":[]}}' \
  $API/api/sessions/<ID>/result

# 앱: 리포트 조회
curl -H "$APP" $API/api/sessions/<ID>/result
```

## 개발 / 배포

```bash
npm install
cp .dev.vars.example .dev.vars        # 로컬용 키
npm run db:migrate:local
npm run dev                            # http://localhost:8787

# 배포 (Cloudflare API 토큰 사용. 토큰은 .secrets.local 에 보관, 깃에 올리지 않음)
$env:CLOUDFLARE_API_TOKEN = "<token>"    # PowerShell
npm run deploy
npm run tail                           # 실시간 로그

# 최초 1회에만 필요했던 것 (이미 완료)
npx wrangler d1 create vehicle-diagnosis-db   # database_id 를 wrangler.jsonc 에 기입
npx wrangler kv namespace create PHOTOS_KV    # id 를 wrangler.jsonc 에 기입
npm run db:migrate:remote
npx wrangler secret put APP_API_KEY
npx wrangler secret put PC_API_KEY
npx wrangler secret put ADMIN_PASSWORD   # 관리 페이지 비밀번호
```

### 사진 저장소를 R2로 전환하기

R2는 대시보드에서 결제수단 등록 후 활성화해야 합니다 (무료 10GB, 전송 무료). 활성화되면:

```bash
npx wrangler r2 bucket create vehicle-diagnosis-photos
# wrangler.jsonc 의 "r2_buckets" 블록 주석 해제
npm run deploy
```

코드는 `PHOTOS`(R2) 바인딩이 있으면 R2를, 없으면 `PHOTOS_KV`를 자동으로 씁니다. 전환 전 KV에 올라간 사진은 더 이상 조회되지 않으므로, 전환은 세션이 비어 있을 때 하는 것이 좋습니다.

## 제한 / 참고

- 사진 1장 최대 20MB (`wrangler.jsonc` 의 `MAX_PHOTO_BYTES`). KV 사용 시 하드 한도 25MB.
- KV Free: 1GB 저장, 일 1,000회 쓰기 (사진 업로드 1장 = 쓰기 1회). 사진이 많아지면 R2로 전환 필요.
- R2는 활성화 시 결제수단 등록이 필요하지만 월 10GB 저장 / 100만 쓰기 / 1,000만 읽기 / 전송 무료 범위 안에서는 0원이며, 서버가 9GB 한도로 자동 관리합니다.
- Workers 요청 본문 제한은 플랜별로 다름 (Free 100MB). 사진은 1장씩 올리는 것을 권장.
- D1 Free: 5GB 저장 / 일 5백만 읽기. R2 Free: 10GB 저장, 전송 무료.
- 세션 하나가 끝나면 앱에서 `DELETE` 하거나, 추후 보관정책(Cron)으로 정리.
