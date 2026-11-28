# ADR-001 — Open Intelligence Gateway Architecture

| Trường | Giá trị |
| --- | --- |
| Trạng thái | **Accepted** — 2026-11-28 (Peter) |
| Ngày | 2026-11-28 |
| Người quyết định | Peter |
| Phạm vi | Toàn bộ sản phẩm OIG |
| Liên quan | EduOS ADR-021 (Gateway Read Adapter) — *không* bị thay thế bởi ADR này |

---

## 1. Bối cảnh

Hiện có ba nhu cầu thu thập dữ liệu bên ngoài:

1. **Referral Intelligence** — đã có prototype script v1/v2, chạy thủ công, không lưu provenance, không có lịch sử.
2. **Education Market Intelligence** cho EduOS (SNA).
3. **Learning Market Intelligence** cho OGC.

Nếu mỗi nhu cầu tự viết crawler riêng thì sẽ có ba bộ code fetch/parse/dedup, ba cách xử lý robots.txt và rate limit, và không có điểm kiểm soát chung về nguồn được phép, thời gian lưu trữ hay quyền truy cập.

Cũng cần tách rõ OIG với **EduOS ADR-021**: Gateway Read Adapter của EduOS phục vụ truy vấn capability và dữ liệu *nội bộ* EduOS. OIG xử lý dữ liệu *bên ngoài*. Hai trách nhiệm này không được gộp lại.

## 2. Quyết định

Xây **Open Intelligence Gateway (OIG)** thành một **sản phẩm độc lập**, trong một repository riêng, theo kiến trúc **API-first, multi-tenant, domain-pack**, dưới dạng **modular monolith** (một codebase, hai process: `api` và `worker`).

### 2.1 Nguyên tắc bắt buộc

| # | Nguyên tắc | Cách thực thi |
| --- | --- | --- |
| P1 | Không phụ thuộc EduOS | Không import code EduOS; giao tiếp chỉ qua REST/Webhook của OIG |
| P2 | Không phụ thuộc OGC | Như P1 |
| P3 | Không chia sẻ database | OIG có PostgreSQL riêng; consumer không có credential DB |
| P4 | Governance từ ngày đầu | Mọi fetch đi qua `PolicyEngine.evaluate()`; không có đường tắt |
| P5 | Thêm nguồn/Pack không sửa Core | `SourceAdapter` và `DomainPack` là interface + registry |
| P6 | AI phân tích, OIG kiểm soát | LLM chỉ nhận dữ liệu *đã qua policy*; output LLM được lưu như một `signal` có `evidence_id`, không bao giờ ghi đè evidence |

### 2.2 Các layer

```
A. Source Layer        Web/RSS · Developer (GitHub/API) · Communities · Authorized feeds
B. Collection &        SourceAdapter: discover → fetch → parse → normalize
   Processing          Pipeline: dedup → language detect → NLP → entity resolution
                       Intelligence: classify → score → trend → signal
C. Intelligence Core   Evidence Store · Knowledge Store · Policy Engine · Alert Engine
D. Consumer Layer      REST API · Webhooks · Event stream  →  EduOS, OGC
```

### 2.3 Mô hình dữ liệu cốt lõi

Có hai vùng dữ liệu với quy tắc cách ly khác nhau:

**Vùng chia sẻ (shared, không gắn tenant)** — dữ liệu công khai thuần, được thu thập một lần và dùng lại:

- `sources` — định nghĩa nguồn (URL, loại adapter, rule riêng của nguồn).
- `evidence` — bản ghi bất biến của mỗi lần fetch: URL, thời điểm, HTTP status, content hash (SHA-256), raw content hoặc tham chiếu, adapter + version. **Append-only.**
- `documents` — nội dung đã normalize, liên kết `evidence_id`; dedup theo `content_hash` + canonical URL.

**Vùng tenant (bắt buộc có `tenant_id`, cách ly bằng PostgreSQL Row-Level Security)**:

- `tenants`, `api_keys`
- `tenant_sources` — tenant nào theo dõi nguồn nào, qua Pack nào.
- `signals` — kết quả phân tích (classification, score, trích xuất). Luôn trỏ về `document_id` → `evidence_id` (provenance chain).
- `entities`, `entity_links` — Knowledge Store theo tenant.
- `subscriptions`, `alerts`, `webhook_deliveries`.
- `audit_log`.

Quy tắc: một tenant **không bao giờ** đọc được `signals`, cấu hình, subscription hay entity của tenant khác. Dữ liệu vùng chia sẻ chỉ lộ ra cho tenant thông qua `tenant_sources` của chính tenant đó.

RLS được bật trên mọi bảng tenant và được ép ở tầng DB bằng `SET LOCAL app.tenant_id`; role ứng dụng `oig_app` không có `BYPASSRLS`. Lỗi lọc ở tầng code vì thế không làm rò dữ liệu.

### 2.4 Policy Engine

Mỗi yêu cầu fetch phải qua `PolicyEngine.evaluate(request)` và nhận về `allow` hoặc `deny` kèm lý do. Lý do được ghi vào `audit_log`. Các rule ở S1:

1. **Source allowlist** — chỉ fetch host đã đăng ký trong `sources` và đang `enabled`.
2. **robots.txt** — tôn trọng `Disallow` cho user-agent `OIG-Bot`; nếu không lấy được robots.txt thì mặc định *deny* với nguồn loại `web` (fail closed).
3. **Rate limit theo host** — mặc định 1 request / 5 giây / host, cấu hình được theo nguồn.
4. **Phương thức thu thập** — `api` > `rss` > `http` > `browser`. `browser` (Playwright) bị tắt mặc định; chỉ bật theo từng nguồn với cờ `allow_browser = true` và ghi chú lý do.
5. **Không vượt xác thực** — adapter không được gửi cookie/credential trừ khi nguồn là `authorized` và credential nằm trong cấu hình của nguồn.
6. **Retention** — mỗi nguồn có `retention_days`; job dọn dẹp xoá raw content quá hạn nhưng vẫn giữ metadata provenance (hash, URL, thời điểm).
7. **Dữ liệu cá nhân** — Pack không được tạo entity loại `person` cho cá nhân riêng tư. Ở S3, NLP sẽ redact email/số điện thoại trong `documents` trước khi chuyển cho LLM.

Với Communities (Reddit, forum), chỉ dùng API chính thức và tuân thủ điều khoản của nền tảng. Không scrape HTML của nền tảng nào đã cấm việc đó trong ToS.

### 2.5 Domain Pack contract

```ts
interface DomainPack {
  id: string;                    // 'referral' | 'education' | 'learning-market'
  version: string;
  classify(doc: NormalizedDocument, ctx: PackContext): Promise<SignalDraft[]>;
  entityTypes?: string[];        // entity types the pack may create
  defaultSources?: SourceSeed[]; // optional source suggestions (still need approval)
}
```

Core gọi Pack, không bao giờ gọi ngược lại. Pack không truy cập DB trực tiếp mà trả về `SignalDraft`, và Core ghi kèm provenance.

### 2.6 Source Adapter contract

```ts
interface SourceAdapter {
  kind: 'rss' | 'http' | 'api' | 'browser';
  fetch(source: Source, ctx: FetchContext): Promise<FetchResult>;   // raw bytes + metadata
  parse(result: FetchResult): Promise<ParsedItem[]>;                // 0..n items
}
```

`FetchContext` cung cấp HTTP client duy nhất của OIG (đã gắn user-agent, timeout, giới hạn kích thước, đã qua policy). Adapter không tự tạo HTTP client.

### 2.7 Công nghệ

| Layer | Lựa chọn | Ghi chú |
| --- | --- | --- |
| Runtime | Node.js 22 + TypeScript (strict) | |
| API | Express | REST, versioned `/v1` |
| DB | PostgreSQL 16 | RLS cho cách ly tenant |
| Queue | Redis + BullMQ | queue `collect`, `process`, `deliver` |
| Fetch | `undici` fetch | Playwright để S4+ và chỉ khi được phép |
| Parse | Cheerio, `fast-xml-parser` | |
| AI/NLP | LLM adapter interface | S3; provider có thể thay thế |
| Deploy | Docker Compose + Nginx | giống EduOS/OGC |

### 2.8 Ranh giới với EduOS ADR-021

| | EduOS ADR-021 Gateway Read Adapter | OIG |
| --- | --- | --- |
| Dữ liệu | Nội bộ EduOS | Bên ngoài (công khai/được cấp phép) |
| Nằm ở | Trong EduOS Workspace | Repository + DB + VM riêng |
| Hướng gọi | Workspace → EduOS data | EduOS → OIG API (như một consumer) |
| Quyết định hiển thị | EduOS | EduOS (OIG chỉ cung cấp intelligence) |

## 3. Các phương án đã cân nhắc

| Phương án | Lý do không chọn |
| --- | --- |
| Module bên trong EduOS | Vi phạm P1; OGC không dùng được; dữ liệu bên ngoài lẫn vào DB trường học |
| Ba crawler riêng cho ba Pack | Trùng code và governance; không có provenance chung |
| Microservices ngay từ đầu | Một người vận hành; chi phí vận hành lớn hơn lợi ích ở quy mô hiện tại |
| Database-per-tenant | Quá nặng cho 2 tenant; RLS đủ mạnh và cho phép chia sẻ evidence công khai |

## 4. Hệ quả

**Tích cực:** một điểm governance duy nhất; mọi signal truy được về evidence gốc; thêm Pack hoặc nguồn mới không sửa Core; EduOS/OGC tích hợp qua API ổn định.

**Đánh đổi:** cần vận hành thêm một stack (DB, Redis, VM); RLS đòi hỏi kỷ luật luôn mở transaction có `app.tenant_id`; vùng dữ liệu chia sẻ cần quy trình duyệt nguồn.

**Rủi ro và cách giảm:**

- *Rò dữ liệu giữa tenant* → RLS + test tự động cố tình đọc chéo tenant (có trong `test/`).
- *Vi phạm ToS/robots* → policy fail-closed, audit log, `browser` tắt mặc định.
- *Chi phí LLM* → chỉ gọi LLM sau dedup; cache theo `content_hash`.

## 5. Gate và Acceptance Criteria

| Phase | Nội dung | Acceptance (đo được) |
| --- | --- | --- |
| **S0** | Architecture & Governance | ADR-001 Accepted; repo độc lập; schema + RLS migration chạy được |
| **S1** | Core + Source Adapter | Thu thập được ít nhất 1 nguồn RSS thật qua worker; mọi fetch có bản ghi audit `allow/deny` |
| **S2** | Evidence & Normalization | 100% `documents` có `evidence_id`; fetch lại nội dung không đổi → không tạo document mới |
| **S3** | Intelligence Engine | Dedup gần-trùng (simhash); language detect; classification qua Pack; LLM adapter có cache |
| **S4** | Referral Pack | Port script v1/v2; scanner chạy theo lịch; lưu lần đầu xuất hiện, nguồn, trạng thái xác minh |
| **S5** | Consumer API | EduOS và OGC đọc signals qua API key riêng; test chéo tenant pass |
| **S6** | Dashboard & Alerts | Subscription → webhook có ký HMAC, retry, lịch sử giao |

Không triển khai VM/production trước khi S0 được chấp nhận và S1 đạt acceptance.

## 6. Câu hỏi mở (cần Peter quyết)

1. ~~**Referral Pack — phạm vi nguồn**~~ → Reddit (Data API, authorized), HN Algolia (public API), GitHub (API + token, tùy chọn). Đã bỏ Bing và Reddit RSS (xem README §S4).
2. ~~**Tên miền/VM**~~ → Chạy chung VM `ogc` (asia-southeast1-c) dưới dạng Compose project riêng, với DB và Redis riêng. Domain: `oig.eduos.vn`.
3. ~~**LLM provider cho S3**~~ → **Groq** (`openai/gpt-oss-120b`), qua adapter OpenAI-compatible. Ngân sách token/tháng đặt theo tenant (mặc định 0).
4. **Retention mặc định:** đề xuất 90 ngày cho raw content, vĩnh viễn cho metadata provenance.

## 7. Lịch sử quyết định

| Ngày | Sự kiện |
| --- | --- |
| 2026-11-28 | Proposed |
| 2026-11-28 | **Accepted** bởi Peter. S0 đóng. Các câu hỏi mở ở §6 vẫn còn mở và được giải quyết trong gate tương ứng (S3: LLM provider; S4: nguồn Referral; trước deploy: VM, retention). |
| 2026-11-28 | S2 đạt acceptance. Bổ sung triển khai cho §2.4 (không đổi quyết định): kiểm tra IP tại thời điểm kết nối (chống DNS-rebinding) và sandbox có timeout cho regex của tenant. |
| 2026-11-28 | S3 đạt acceptance cho simhash, language và Pack classification. LLM adapter đã có (cache theo tenant, ngân sách tháng mặc định 0, ẩn PII); provider thật còn chờ §6 Q3. Ngưỡng near-duplicate là 8 (hiệu chỉnh từ thực nghiệm, thay cho mức 3 hay dùng ở web-scale). |
| 2026-11-28 | §6 Q3 đã giải quyết: Groq là provider đầu tiên. Adapter OpenAI-compatible dùng preset; provider có API riêng được thêm bằng một file `LlmProvider`. |
| 2026-11-28 | S4 (code + test): Referral Pack 1.0 port từ v2. Adapter `api` (Reddit OAuth, HN Algolia, GitHub search). Credential chỉ gửi cho nguồn `authorized` và bị gỡ khi redirect sang host khác. Thêm `signals.event_at` và tự expire link sau 48 giờ. Còn chờ chạy với credential thật. |
| 2026-11-28 | **S1 đạt acceptance** trên VM OGC (Docker Compose project `oig`, chạy chung host với OGC, DB riêng): nguồn thật Hacker News, HTTP 200, evidence `b61f9cbe-dce6-4e2d-a635-81c149b342d6`, 2 document, 2 referral signal cho tenant SNA. Nguồn Reddit thiếu credential được bỏ qua và ghi audit đúng thiết kế. |
| 2026-11-28 | S6 (một phần): OIG Console. Giao diện tenant và quản trị, chuỗi bằng chứng, xác minh signal. Do Nginx của OIG phục vụ, CSP `'self'`, font tự host. Webhooks/alerts vẫn chưa làm. |
| 2026-11-28 | Discovery Engine (§2.2, lớp B) bản đầu: admin thêm nguồn theo mẫu, tìm feed của website, chạy thử qua đầy đủ policy mà không ghi evidence. URL, loại và nhóm nguồn không sửa được sau khi tạo. Sửa lỗi: audit hệ thống trước đây bị RLS ẩn khỏi admin, nay đọc qua `oig_admin_audit()`. |
| 2026-11-28 | Public tại `https://oig.eduos.vn` qua Nginx của host (TLS Let's Encrypt). Chỉ public console tenant và `/v1/*`; `/v1/admin/*` bị chặn ở hai lớp (host trả 404, Nginx của OIG từ chối khi có header `X-OIG-Via`), đã kiểm tra trên production. Quản trị chỉ qua IAP tunnel. |
| 2026-11-28 | Pack 02 `education` 1.0: 11 chủ đề (8 tiêu chí của SNA + tuyển sinh, học bổng, tuyển dụng), gán trường theo domain/tên gọi, xếp bài báo nhắc nhiều trường vào "Thị trường chung", diff cho trang theo dõi thay đổi, AI có quy tắc dự phòng. Core: truyền phiên bản trước cho Pack; các phiên bản của cùng một trang không còn bị coi là near-duplicate. |
| 2026-11-28 | Cấu hình Domain Pack theo tenant (`tenant_packs`, RLS), gộp nông với cấu hình riêng của từng nguồn trong `oig_source_subscribers()`. Thao tác hàng loạt cho subscription và nguồn. Tenant có thể ngừng hoạt động / kích hoạt lại (giữ dữ liệu). Không xoá tenant qua API. |
| 2026-11-28 | Ngành (`sources.sector`): nhãn tự do do admin đặt để nhóm nguồn (Giáo dục, Bất động sản, Ngoại ngữ…). Chỉ dùng để tổ chức, không ảnh hưởng policy, thu thập hay Pack. Tên ngành được gộp không phân biệt hoa thường theo cách viết đang có. |
| 2026-11-28 | Bộ đánh giá (evaluation sets): ảnh chụp cố định của tin thật + nhãn do người gán; mỗi lần chạy chấm Pack (chỉ quy tắc, hoặc có AI) theo liên quan, đối tượng, chủ đề, sắc thái, trùng lặp, và so với lần chạy trước. Pack tham gia qua `DomainPack.evaluation`. Lần chạy có AI không tính vào ngân sách tenant, có bộ nhớ đệm theo prompt và giới hạn 600k token. Quy ước: mọi thay đổi thuật toán hay prompt của Pack phải kèm một lần chạy trước và sau trên bộ đánh giá của ngành. |
| 2026-11-28 | Nhập/xuất nguồn hàng loạt: CSV (tên cột tiếng Việt hoặc tiếng Anh) hoặc JSON `oig.sources/v1`. Luôn xem trước; mỗi dòng qua cùng kiểm tra như thêm tay; nhập không bao giờ sửa nguồn đã có; có thể gắn luôn cho tenant + Pack. Khi xuất, các khoá cấu hình có dạng bí mật bị loại bỏ. |
| 2026-11-28 | Domain Pack dạng khai báo (`oig.pack/v1`, `docs/packs.md`): file JSON chỉ chứa dữ liệu (chủ đề, từ khoá, đối tượng, hướng dẫn AI, nguồn mẫu, tin mẫu có nhãn), được một bộ máy chung thực thi; không nhận code hay regex từ file. Lưu trong `pack_definitions` kèm lịch sử phiên bản; vòng đời nháp → bật → tắt; nâng cấp cần phiên bản cao hơn và mặc định quay về nháp. Pack có sẵn (education, referral) vẫn là code. |
| 2026-11-28 | Mở tenant bằng wizard: `POST /v1/admin/onboarding` tạo tenant, key, cấu hình Pack, nguồn mới và gắn nguồn, ngân sách AI trong một transaction (all-or-nothing). Ước tính ngân sách = tin/ngày (đo 14 ngày, hoặc mức mặc định theo loại nguồn) × 30 × 10–30% × 2.500 token, đề xuất cao hơn 20%. Trang tenant có danh mục mức sẵn sàng (8 mục). Pack khai báo thêm `sector` và `usesLlm`. |
| 2026-11-28 | Sửa ước tính ngân sách trong wizard: lượng tin/ngày tính theo ngày đăng (lần thu thập đầu của feed kéo về cả loạt bài cũ, trước đây làm ước tính phình lên nhiều lần); tỷ lệ tin cần AI được đo bằng cách chạy chính Pack (chỉ quy tắc, không tốn token) với cấu hình vừa nhập trên tối đa 300 tin trong 14 ngày gần nhất; dưới 20 tin thì dùng giả định 10–30%. |
| 2026-11-28 | Giao diện tenant làm mới theo thiết kế đã duyệt trên canvas: bộ nhận diện (Mực #1D3B37, menu xanh #0E6A61, Source Serif 4 + IBM Plex Sans tự lưu trữ, vệt vàng chỉ cho dữ kiện), menu ngang có số chờ xác minh, trang Bản tin (`GET /v1/briefing`: câu tóm tắt sinh từ dữ liệu, không dùng AI), hộp Signal có khung đọc, phím tắt và xác minh hàng loạt (`POST /v1/signals/bulk`). Thuật ngữ thống nhất: Đã xác nhận / Đã bác bỏ / Đã lưu trữ. Phía quản trị nhận bộ màu mới; bố cục quản trị làm ở bước sau. |
- **2026-11-28 — Quản trị đăng nhập bằng Google trên domain public.** Trước đây quản trị chỉ qua IAP tunnel bằng admin token, bất tiện khi dùng hằng ngày. Quyết định: thêm đăng nhập Google (OIDC code + PKCE, allowlist email, cookie HttpOnly/Secure/SameSite=Strict lưu hash, 12 giờ tuyệt đối / 120 phút không dùng, header CSRF cho thao tác ghi). Admin token giữ lại làm đường dự phòng nhưng **bị từ chối trên domain public**. Nginx của host vẫn trả 404 cho `/v1/admin/*` khi không có cookie phiên, nên bề mặt tấn công public chỉ mở cho người đã có phiên. Phương án loại: tự quản mật khẩu (thêm việc lưu hash, reset, 2FA); IAP cho web (phải đổi sang load balancer).
- **2026-11-28 — S5 Consumer Integration: Consumer API `/v2` tách khỏi `/v1`.** `/v1` trả về gần nguyên cột database và phục vụ console, nên không phù hợp làm hợp đồng cho EduOS/OGC. Quyết định: `/v2` là hợp đồng công khai (DTO zod strict, OpenAPI 3.1 sinh từ cùng schema, lỗi `{error:{code,message}}`), có quota theo API key; payload webhook dùng cùng dạng `Signal`. Đổi `/v2` là breaking change và cần phiên bản mới; `/v1` có thể đổi cùng console.

