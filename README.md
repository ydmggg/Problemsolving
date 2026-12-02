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
| Workers | REST API (`src/index.js`) |
| D1 | 세션 / 사진 메타 / 진단결과 테이블 (`migrations/`) |
| R2 | 사진 원본 파일 저장 (`vehicle-diagnosis-photos` 버킷) |

## 인증

모든 `/api/*` 요청에 헤더 `X-API-Key: <키>` 필요 (또는 `Authorization: Bearer <키>`).

| 키 | 역할 | 할 수 있는 것 |
|---|---|---|
| `APP_API_KEY` | 앱 | 세션 생성, 사진 업로드, 조회, 결과 조회, 삭제 |
| `PC_API_KEY` | PC | 세션 조회, 사진 다운로드, claim, 결과 업로드 |

키는 `wrangler secret put APP_API_KEY` / `wrangler secret put PC_API_KEY` 로 등록합니다 (코드/깃에 넣지 않음).

## API

Base URL: `https://vehicle-diagnosis-api.<account>.workers.dev`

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

### 세션 상태

`pending`(앱 업로드 완료) → `processing`(PC가 claim) → `done`(결과 저장) / `failed`

## 예제 (curl)

```bash
API=https://vehicle-diagnosis-api.<account>.workers.dev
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

# 최초 1회 (Cloudflare 리소스 생성)
npx wrangler login
npx wrangler d1 create vehicle-diagnosis-db   # database_id 를 wrangler.jsonc 에 기입
npx wrangler r2 bucket create vehicle-diagnosis-photos
npm run db:migrate:remote
npx wrangler secret put APP_API_KEY
npx wrangler secret put PC_API_KEY

npm run deploy
npm run tail                           # 실시간 로그
```

## 제한 / 참고

- 사진 1장 최대 20MB (`wrangler.jsonc` 의 `MAX_PHOTO_BYTES`).
- Workers 요청 본문 제한은 플랜별로 다름 (Free 100MB). 사진은 1장씩 올리는 것을 권장.
- D1 Free: 5GB 저장 / 일 5백만 읽기. R2 Free: 10GB 저장, 전송 무료.
- 세션 하나가 끝나면 앱에서 `DELETE` 하거나, 추후 보관정책(Cron)으로 정리.
