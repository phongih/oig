# Open Intelligence Gateway (OIG)

Nền tảng độc lập thu thập và phân tích dữ liệu từ nguồn bên ngoài (công khai hoặc được cấp phép), thành intelligence có cấu trúc và truy được nguồn gốc. Thiết kế API-first, multi-tenant, domain-pack.

Kiến trúc: [`docs/adr/ADR-001-open-intelligence-gateway-architecture.md`](docs/adr/ADR-001-open-intelligence-gateway-architecture.md)

> Trạng thái: **S0 đóng · S1 đạt (nguồn thật trên VM OGC) · S2 · S3 đạt (Groq) · S4 đang chạy (HN), chờ credential Reddit.** Chưa dùng cho production.

## OIG Console

Giao diện web (React + TypeScript, thư mục `web/`), do Nginx của OIG phục vụ tại `http://127.0.0.1:8088`.

- **Tenant** (đăng nhập bằng API key): tổng quan, danh sách signal (lọc theo trạng thái và tuổi bài đăng), xác minh kèm ghi chú, **chuỗi bằng chứng** của từng lần xuất hiện (nguồn → bài đăng → lần thu thập kèm hash → quyết định policy), nguồn đang theo dõi, usage AI.
- **Quản trị** (đăng nhập bằng admin token): tình trạng từng nguồn (hoạt động, bị chặn, thiếu cấu hình) kèm nút thu thập ngay và tạm dừng; tenant (tạo, cấp hoặc thu hồi key, ngân sách AI); audit hệ thống.

### Tự thêm và quản trị nguồn

Admin thêm nguồn ngay trên console, theo mẫu:

| Mẫu | Admin chỉ cần nhập |
| --- | --- |
| Feed RSS hoặc Atom | địa chỉ feed |
| Website (tự tìm feed) | địa chỉ website. OIG đọc các `<link rel="alternate">` của trang (hoặc thử `/feed/`, `/rss.xml`), rồi liệt kê các feed **cùng host** để chọn |
| Trang web (theo dõi thay đổi) | địa chỉ trang, CSS selector (không bắt buộc) |
| Subreddit / Tìm kiếm Reddit | tên subreddit hoặc cụm từ (cần credential Reddit) |
| Tìm kiếm Hacker News | cụm từ |
| Tìm kiếm GitHub | cụm từ (cần `GITHUB_TOKEN`) |

- **Chạy thử trước khi lưu:** OIG cho xem quyết định của policy, HTTP status và 5 mục mẫu. Lần chạy thử đi qua đầy đủ governance (robots, allowlist, network guard, chờ đến lượt theo rate limit) và chỉ ghi audit, **không ghi evidence hay document**. Nguồn bị policy từ chối thì không lưu được.
- **Trang chi tiết nguồn:** sửa tên, chu kỳ, khoảng cách giữa các request, thời hạn giữ nội dung gốc, ghi chú điều khoản, CSS selector; gắn hoặc gỡ tenant kèm cấu hình Pack; xem lịch sử thu thập, quyết định policy gần đây và tài liệu mới nhất.
- **Không sửa được:** URL, loại và nhóm nguồn (để chuỗi bằng chứng không bị lẫn), và provider của nguồn API.
- **Credential vẫn chỉ nằm trong `.env`.** Console chỉ cho biết provider nào đã đủ biến môi trường, không bao giờ hiển thị giá trị.
- Thêm mẫu mới = thêm một mục trong `src/core/engine/templates.ts`. Console tự hiển thị, không cần sửa giao diện.

### Quản trị tenant

- **Trang chi tiết tenant** (Tenant → bấm tên): trạng thái, cấu hình Domain Pack chung, nguồn đang gắn, gắn thêm nhiều nguồn, và API key (kèm thời điểm dùng gần nhất).
- **Cấu hình Pack theo tenant:** ví dụ danh sách trường theo dõi của SNA được khai báo một lần và áp dụng cho mọi nguồn của SNA gắn với Pack đó. Cấu hình riêng của một nguồn (nếu có) ghi đè các khoá tương ứng. Thao tác "Bỏ cấu hình riêng" chuyển các nguồn về dùng cấu hình chung.
- **Thao tác hàng loạt:** ở trang Nguồn, chọn nhiều nguồn để gắn cho một tenant và Pack, hoặc tạm dừng / bật lại. Ở trang tenant, chọn nhiều nguồn để gỡ hoặc bỏ cấu hình riêng. Mỗi thao tác chạy trong một transaction và được ghi audit.
- **Ngừng hoạt động tenant:** mọi API key mất tác dụng ngay, OIG ngừng thu thập và phân tích cho tenant, dữ liệu được giữ nguyên, có thể kích hoạt lại bất cứ lúc nào. Không có chức năng xoá tenant trên console.

Key chỉ được giữ trong `sessionStorage` của tab. Font được tự host; console không gửi request nào ra bên thứ ba và chạy dưới CSP `default-src 'self'`.

**Truy cập từ máy của bạn** (OIG chỉ nghe ở localhost của VM):
```bash
ssh -L 8088:127.0.0.1:8088 july@<ip-vm-ogc>
# rồi mở http://localhost:8088
```

**Public domain (`oig.eduos.vn`)**: chỉ console tenant và `/v1/*` được public. `/v1/admin/*` bị chặn ở hai lớp: Nginx của host trả 404, và Nginx của OIG từ chối mọi request mang header `X-OIG-Via` (header do proxy public luôn gắn vào). Quản trị vẫn chỉ đi qua IAP tunnel. Cấu hình mẫu: `deploy/public-proxy/oig.eduos.vn.conf`.

Phát triển: `npm run dev:api` ở thư mục gốc, và `cd web && npm run dev` (Vite proxy `/v1` sang `:8080`).

## Luồng dữ liệu

```
source ──► PolicyEngine ──► SourceAdapter.fetch ──► evidence (append-only, sha256)
              │ allow/deny → audit_log                 │
              ▼                                        ▼
        robots · allowlist · SSRF ·             SourceAdapter.parse → documents (dedup)
        rate limit · method                            │
                                                       ▼  oig_source_subscribers()
                                     DomainPack.classify (per tenant, RLS-bound tx)
                                                       │
                                                       ▼
                         signals ◄── signal_occurrences ──► documents ──► evidence
                                                       │
                                               REST /v1 (API key per tenant)
```

## Cấu trúc

```
src/
├── core/
│   ├── types.ts              Contract: SourceAdapter, DomainPack, PolicyDecision
│   ├── governance/           PolicyEngine, robots.txt (RFC 9309), rate limiter, network guard
│   ├── collection/           raw fetcher (UA, timeout, giới hạn byte) + guarded client
│   ├── store/                evidence, documents, signals, audit, sources
│   ├── pipeline/             collect (fetch→evidence→documents), process (packs→signals)
│   ├── runtime.ts, queue.ts
├── adapters/                 rss (RSS 2.0 + Atom), http-page, api/ (reddit, hn-algolia, github-search)  ← thêm adapter ở đây
├── packs/                    referral  ← thêm Domain Pack ở đây
├── api/                      Express: /v1 (tenant), /v1/admin
├── cli/                      migrate, oig (collect-once, packs)
└── worker.ts                 BullMQ workers + lịch thu thập
migrations/                   SQL schema + RLS
deploy/                       postgres init (roles), nginx
```

## Chạy local

Yêu cầu Node 22+, PostgreSQL 16 và Redis.

```bash
cp .env.example .env          # điền mật khẩu + OIG_ADMIN_TOKEN (≥ 32 ký tự)
npm ci

# Postgres: tạo 2 role (xem deploy/postgres-init.sh), sau đó:
npm run migrate               # dùng DATABASE_ADMIN_URL (oig_owner)

npm run dev:api               # :8080
npm run dev:worker
```

Hoặc chạy cả stack bằng Docker Compose (Nginx bind vào `127.0.0.1:8088`):

```bash
docker compose up -d --build
docker compose logs -f worker
```

## Dùng thử: tenant → nguồn → signal

```bash
A="authorization: Bearer $OIG_ADMIN_TOKEN"; H=http://localhost:8080

# 1. Tenant (API key chỉ hiện một lần)
curl -XPOST $H/v1/admin/tenants -H "$A" -H 'content-type: application/json' \
  -d '{"slug":"sna","name":"SNA"}'

# 2. Nguồn (vùng chia sẻ). Ghi lại kết quả review ToS vào termsNotes.
curl -XPOST $H/v1/admin/sources -H "$A" -H 'content-type: application/json' \
  -d '{"kind":"rss","name":"Example blog","url":"https://example.com/feed.xml","fetchIntervalMinutes":60,"termsNotes":"RSS công khai, ToS cho phép"}'

# 3. Tenant đăng ký nguồn qua một Domain Pack
curl -XPOST $H/v1/admin/tenants/<tenantId>/subscriptions -H "$A" -H 'content-type: application/json' \
  -d '{"sourceId":"<sourceId>","packId":"referral"}'

# 4. Thu thập ngay (bình thường worker tự chạy theo lịch)
curl -XPOST $H/v1/admin/sources/<sourceId>/collect -H "$A"
#    hoặc đồng bộ, không qua queue:
npm run oig -- collect-once <sourceId>

# 5. Đọc kết quả bằng API key của tenant
curl $H/v1/signals -H "authorization: Bearer <apiKey>"
curl $H/v1/signals/<id> -H "authorization: Bearer <apiKey>"     # kèm provenance
curl -XPATCH $H/v1/signals/<id> -H "authorization: Bearer <apiKey>" \
  -H 'content-type: application/json' -d '{"status":"verified","note":"đã kiểm tra"}'
```

## API

| Method | Path | Scope | Mô tả |
| --- | --- | --- | --- |
| GET | `/health` | — | DB health |
| GET | `/v1/me` | key | Tenant hiện tại |
| GET | `/v1/packs` | key | Domain Pack đã đăng ký |
| GET | `/v1/sources` | key | Nguồn tenant đang theo dõi |
| GET | `/v1/stats` | key | Số liệu tổng quan cho console |
| GET | `/v1/usage/llm` | key | Ngân sách và usage LLM tháng này |
| GET | `/v1/signals` | `signals:read` | Lọc `pack, type, status, since`; phân trang `limit, cursor` |
| GET | `/v1/signals/:id` | `signals:read` | Signal + chuỗi provenance (occurrence → document → evidence → policy decision) |
| PATCH | `/v1/signals/:id` | `signals:write` | Trạng thái xác minh: `unverified/verified/rejected/expired` (có audit) |
| POST | `/v1/admin/tenants` | admin | Tạo tenant + API key đầu tiên |
| POST | `/v1/admin/tenants/:id/api-keys` | admin | Cấp thêm key |
| POST | `/v1/admin/tenants/:id/api-keys/:prefix/revoke` | admin | Thu hồi key (prefix = 8 ký tự sau `oig_`) |
| PUT | `/v1/admin/tenants/:id/llm-budget` | admin | Đặt ngân sách token LLM/tháng (0 = tắt) |
| GET | `/v1/admin/tenants` | admin | Danh sách tenant (chỉ gồm số đếm) |
| GET | `/v1/admin/tenants/:id` | admin | Chi tiết tenant: key, nguồn đang gắn, cấu hình Pack |
| PATCH | `/v1/admin/tenants/:id` | admin | Đổi tên; `status: suspended` (ngừng hoạt động) hoặc `active` |
| PUT | `/v1/admin/tenants/:id/packs/:packId` | admin | Cấu hình Pack chung của tenant |
| POST | `/v1/admin/tenants/:id/subscriptions/bulk` | admin | `add` / `remove` / `clear_override` cho nhiều nguồn |
| POST | `/v1/admin/sources/bulk` | admin | Tạm dừng hoặc bật lại nhiều nguồn |
| GET | `/v1/admin/sources` | admin | Nguồn kèm tình trạng, quyết định gần nhất |
| GET | `/v1/admin/sources/:id` | admin | Chi tiết nguồn: tenant, lịch sử thu thập, quyết định, tài liệu |
| PATCH | `/v1/admin/sources/:id` | admin | Sửa tên, chu kỳ, retention, ghi chú điều khoản, config; bật/tạm dừng |
| GET | `/v1/admin/catalog` | admin | Mẫu nguồn, Domain Pack, tình trạng credential |
| POST | `/v1/admin/templates/:id/draft` | admin | Tạo bản nháp nguồn từ mẫu |
| POST | `/v1/admin/discover` | admin | Tìm feed của một website |
| POST | `/v1/admin/probe` | admin | Chạy thử một bản nháp (không ghi evidence) |
| DELETE | `/v1/admin/tenants/:id/subscriptions/:sourceId/:packId` | admin | Gỡ nguồn khỏi tenant |
| POST | `/v1/admin/sources` | admin | Đăng ký nguồn |
| POST | `/v1/admin/tenants/:id/subscriptions` | admin | Gắn nguồn + pack cho tenant |
| POST | `/v1/admin/sources/:id/collect` | admin | Đưa vào hàng đợi thu thập |
| GET | `/v1/admin/audit` | admin | Audit hệ thống (quyết định fetch) |

## Governance (ADR-001 §2.4)

Mọi request, kể cả từng bước redirect, đều đi qua `PolicyEngine.evaluate()`. Rule đầu tiên trả về deny sẽ thắng:

1. Nguồn phải `enabled`.
2. Chỉ cho phép `http(s)`; không chấp nhận credential nằm trong URL.
3. Host phải đã đăng ký cho nguồn (hoặc nằm trong `config.allowedHosts`). Redirect sang host lạ bị chặn.
4. `browser` bị tắt cho tới khi có `allow_browser` kèm lý do.
5. Network guard: chặn loopback, mạng private, link-local và metadata endpoint (chống SSRF). Địa chỉ được kiểm lại **ngay lúc mở socket**, nên DNS-rebinding không vượt qua được.
6. robots.txt theo RFC 9309. 5xx hoặc lỗi mạng thì **fail closed**. Chỉ nguồn `authorized` mới được bỏ qua robots.txt.
7. Rate limit theo host (mặc định 5 giây/request). Job bị dời lại chứ không thất bại.

Cách ly tenant được ép bằng **PostgreSQL RLS** (`app.tenant_id`). Role `oig_app` không có `BYPASSRLS`. Chỉ có ba hàm `SECURITY DEFINER` hẹp được vượt RLS: tra API key, danh sách subscriber của một nguồn, và danh sách nguồn active. Bảng evidence là append-only, được ép bằng trigger. Retention chỉ xoá raw body, còn hash/URL/thời điểm được giữ lại.

## Mở rộng không sửa Core

**Adapter mới:** implement `SourceAdapter` trong `src/adapters/x.ts` rồi thêm một dòng vào `src/adapters/index.ts`. Adapter chỉ được gọi mạng qua `ctx.fetch`.

**Domain Pack mới:** implement `DomainPack` trong `src/packs/<id>/index.ts` rồi thêm một dòng vào `src/packs/index.ts`. Pack trả về `SignalDraft[]` và không truy cập DB; Core tự ghi signal kèm provenance.

## Test

```bash
npm run test:unit
# Integration (Postgres thật, app role + owner role):
OIG_TEST_DATABASE_URL=postgres://oig_app:...@localhost/oig_test \
OIG_TEST_DATABASE_ADMIN_URL=postgres://oig_owner:...@localhost/oig_test npm test
```

Integration test kiểm tra: provenance chain, dedup khi re-fetch, version mới khi nội dung đổi, **đọc/ghi chéo tenant bị RLS chặn**, audit khi đổi trạng thái, cursor pagination, robots deny, redirect sang host lạ, evidence append-only, và validate input admin.

## Nghiệm thu S1 — việc còn lại

- [x] Thu thập được nguồn thật (Hacker News) trên VM OGC, 2026-11-28.

## Nghiệm thu S2 — Evidence & Normalization

| Acceptance (ADR-001 §5) | Bằng chứng |
| --- | --- |
| 100% `documents` có `evidence_id` | `NOT NULL` + FK trong schema; test `S2 acceptance` xác nhận 0 document bị gãy provenance, và evidence cùng nguồn |
| Fetch lại nội dung không đổi → không tạo document mới | test `re-fetching unchanged content…`: `seen_count` tăng, không thêm document, không lưu lại raw |

Hardening thêm trong S2:

- **DNS-rebinding:** IP được kiểm lại ở tầng socket (`createGuardedLookup`).
- **ReDoS:** regex của tenant chạy trong `vm` với ngân sách 250ms/pattern. Pattern quá hạn bị bỏ qua và ghi log; các pattern khác vẫn chạy bình thường.
- **Retention:** có test cho việc xoá raw quá hạn, đồng thời kiểm tra hash, URL và thời điểm vẫn được giữ.

## S3 — Intelligence Engine

| Acceptance (ADR-001 §5) | Trạng thái |
| --- | --- |
| Dedup gần-trùng (simhash) | ✅ Simhash 64-bit trên word 3-shingle, so khớp **giữa các nguồn** trong cửa sổ 90 ngày. Ngưỡng Hamming ≤ 8 được hiệu chỉnh từ thực nghiệm: bản sửa 1–3 từ có p90 = 5–8, văn bản không liên quan có min = 25. Kết quả lưu ở `documents.near_duplicate_of`. |
| Language detect | ✅ `franc-min`, kèm heuristic dấu tiếng Việt cho văn bản ngắn. Lưu `language` (ISO 639-1) và `language_confidence`. |
| Classification qua Pack | ✅ Pack nhận `PackContext` (gồm `llm`); Core ghi signal kèm provenance. |
| LLM adapter có cache | ✅ Provider đầu tiên: **Groq** (`openai/gpt-oss-120b`). Có cache theo tenant, ngân sách và redaction. ⏳ Chưa kiểm tra với Groq thật (chạy `oig llm-ping`). |

LLM layer (`src/core/llm/`):

- Pack gọi `ctx.llm.complete({ task, prompt, ... })`. Kết quả là `ok` (kèm `cached`) hoặc `skipped` với lý do `llm_disabled | budget_exhausted | near_duplicate | no_provider`.
- **Email và số điện thoại được ẩn trước khi gửi đi.** Số tiền và ngày tháng được giữ nguyên.
- Cache và sổ usage nằm chung trong bảng `llm_calls`, cách ly bằng RLS theo tenant. Cache của tenant này không phục vụ tenant khác.
- **Mặc định tắt:** `tenants.llm_monthly_token_budget = 0`. Bật bằng `PUT /v1/admin/tenants/:id/llm-budget {"monthlyTokens": N}`. Xem usage qua `GET /v1/usage/llm`.
- Document gần trùng không được gọi LLM (ADR §4: chỉ gọi LLM sau dedup).
### Cấu hình Groq

```bash
# .env
OIG_LLM_PROVIDER=groq
OIG_LLM_API_KEY=gsk_...          # không commit
# OIG_LLM_MODEL=openai/gpt-oss-120b   (mặc định)

npm run oig -- llm-ping          # kiểm tra kết nối, in ra số token và độ trễ
```

Adapter có retry cho 429 (tôn trọng header `retry-after`) và 5xx, dùng exponential backoff (tối đa 3 lần). Lỗi 4xx không retry. Khi lỗi, Pack nhận `{status:'error'}`; không có gì được cache hay tính vào ngân sách. API key không bao giờ xuất hiện trong log hay thông báo lỗi.

### Thêm nhà cung cấp khác

| Loại | Cách thêm |
| --- | --- |
| API tương thích OpenAI (OpenAI, DeepSeek, Together, OpenRouter, Mistral, vLLM, Ollama…) | Thêm 1 entry vào `PRESETS` trong `src/core/llm/providers/openai-compatible.ts`, hoặc dùng luôn `OIG_LLM_PROVIDER=openai-compatible` + `OIG_LLM_BASE_URL` + `OIG_LLM_MODEL`. |
| API riêng (Anthropic, Gemini…) | Tạo `src/core/llm/providers/<tên>.ts` implement `LlmProvider { id, model, complete(req) }`, rồi thêm 1 `case` trong `registry.ts`. |

Core, Pack và cache không cần sửa. Cache key có chứa provider và model, nên khi đổi model thì cache cũ không bị dùng nhầm.

## S4 — Referral Pack (port từ claude-referral-scanner v2)

Giữ lại từ v2: chỉ đọc nội dung đăng công khai, không đoán hay dò mã, không đăng nhập; đọc cả **bình luận**; dùng **thời gian đăng bài**; **không kiểm tra "reachable"** (claude.ai trả về 200 cho mọi mã, kể cả mã sai hay hết lượt). Việc xác minh vẫn do người làm, qua `PATCH /v1/signals/:id`.

| Nguồn v2 | Trong OIG | Lý do |
| --- | --- | --- |
| Reddit RSS (r/ClaudeAI, r/ClaudeCode, r/Anthropic; bài + bình luận; tìm kiếm) | **Reddit Data API** (OAuth app-only), nguồn `authorized` | Reddit yêu cầu truy cập tự động phải qua Data API; robots.txt chặn crawler |
| Hacker News Algolia | Giữ nguyên, `community`, tôn trọng robots.txt | API công khai |
| GitHub Issues (tùy chọn) | GitHub REST API + token, `authorized`, tùy chọn `--include-github` | |
| Bing RSS | **Bỏ** | robots.txt chặn `/search`; truy vấn tự động nằm ngoài điều khoản của Bing |

Tương ứng giữa v2 và OIG:

| v2 | OIG |
| --- | --- |
| `PostedUtc` | `signals.event_at`: thời gian đăng **sớm nhất** trong tất cả các lần xuất hiện |
| `FirstSeenUtc` | `signals.first_seen_at` |
| `Source; Source` (gộp chuỗi) | `signal_occurrences`: mỗi nơi xuất hiện là một dòng, có provenance đầy đủ |
| `-MaxAgeHours 48` | `GET /v1/signals?postedWithinHours=48`; ngoài ra link `unverified` tự chuyển sang `expired` sau 48 giờ (job chạy mỗi giờ) |
| `-WatchMinutes` + bíp | Worker chạy theo lịch (Reddit 10–15 phút, HN 15, GitHub 30); thông báo đẩy sẽ có ở S6 (webhooks) |
| `referrals.json/csv` | Postgres + REST API |

### Chạy thật

1. Tạo Reddit app loại **script** tại https://www.reddit.com/prefs/apps và đồng ý Reddit Data API Terms.
2. Điền `.env`:
   ```
   REDDIT_CLIENT_ID=...
   REDDIT_CLIENT_SECRET=...
   REDDIT_USER_AGENT=server:oig:0.1 (by /u/<reddit-username>)
   GITHUB_TOKEN=...            # tùy chọn
   ```
3. Đăng ký nguồn và gắn vào tenant (idempotent):
   ```bash
   npm run oig -- seed-referral <tenantId> [--include-github]
   npm run oig -- collect-once <sourceId>       # chạy thử một nguồn
   ```
4. Xem link mới trong 48 giờ qua:
   ```bash
   curl "$H/v1/signals?pack=referral&status=unverified&postedWithinHours=48" -H "authorization: Bearer <apiKey>"
   ```

Thiếu credential thì nguồn sẽ được bỏ qua và ghi audit (`fetch.config_error`), không retry. Credential chỉ được gửi cho nguồn `authorized`, và bị gỡ khỏi request nếu redirect sang host khác.

## Pack 02 — Thị trường giáo dục (`education`)

Mỗi tài liệu liên quan tạo **một signal**, gồm: trường nào, thuộc chủ đề nào, sắc thái, tóm tắt tiếng Việt, và các dữ kiện (mức phí, tỷ lệ, ngày, hạn chót).

- **11 chủ đề:** 8 tiêu chí trong báo cáo so sánh của SNA (Học phí, Chương trình học, CSVC, Đội ngũ GV, Đầu ra, Vị trí/Đi lại, Sĩ số, Ngoại khoá) và 3 chủ đề tuyển sinh (Tuyển sinh/Sự kiện, Học bổng, Tuyển dụng).
- **Cấu hình theo tenant:** danh sách trường theo dõi, mỗi dòng `Tên | domain | tên gọi khác`. Bài trên domain của trường được gán cho trường đó. Bài báo nhắc **nhiều** trường được xếp vào **Thị trường chung**, kèm danh sách các trường được nhắc. Bài không liên quan (ví dụ tin giá xăng) bị loại trước khi gọi AI, nên không tốn token.
- **Trang theo dõi thay đổi** (mẫu "Trang web"): lần thu thập đầu tiên là mốc. Các lần sau, signal mô tả **phần thay đổi** (diff dòng), ví dụ học phí lớp 1–5 từ 600 lên 630 triệu.
- **AI (Groq)** dùng ngân sách của tenant. Không có AI thì Pack dùng bộ quy tắc từ khoá tiếng Việt và tiếng Anh, so khớp được cả khi viết không dấu; chủ đề lấy từ tiêu đề được tính gấp đôi, từ khoá chỉ xuất hiện một lần ở thân bài không đủ để gán chủ đề. Mỗi signal ghi rõ cách phân loại trong `payload.method`.
- **Console → Thị trường:** ma trận trường × chủ đề (30, 90 hoặc 365 ngày). Bấm vào một ô để xem tin; ô viền đỏ có tin tiêu cực, chấm xanh là có tin chưa xem.

Bật cho SNA: thêm nguồn (Website, Trang web, RSS báo chí), gắn cho tenant với Pack **Thị trường giáo dục**, điền danh sách trường, rồi đặt ngân sách AI ở Tenant → Ngân sách AI. Mỗi tài liệu tốn khoảng 2.000–3.000 token khi gọi AI.

## Chưa có

Entity resolution (Knowledge Store); Pack 03 Learning Market (OGC); S5 tích hợp EduOS/OGC; webhooks/alerts (S6).
