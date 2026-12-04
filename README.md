# Open Intelligence Gateway (OIG)

OIG là nền tảng độc lập thu thập dữ liệu từ nguồn bên ngoài (công khai hoặc được cấp phép) và biến nó thành intelligence có cấu trúc, truy được nguồn gốc. Thiết kế API-first, multi-tenant, theo Domain Pack.

> **AI phân tích; OIG kiểm soát dữ liệu, quyền và quy trình.**

- Kiến trúc và lịch sử quyết định: [`docs/adr/ADR-001-open-intelligence-gateway-architecture.md`](docs/adr/ADR-001-open-intelligence-gateway-architecture.md)
- Định dạng Domain Pack dạng khai báo: [`docs/packs.md`](docs/packs.md)
- Pack mẫu Bất động sản: [`packs/real-estate.json`](packs/real-estate.json)

**Trạng thái (11/2026):** chạy thử nội bộ trên VM OGC tại `https://oig.eduos.vn`. S0–S4 đạt; S6 đã có console (chưa có webhooks/alerts); S5 (tích hợp EduOS/OGC) chưa làm.

## Mục lục

1. [Nguyên tắc](#nguyên-tắc)
2. [Luồng dữ liệu](#luồng-dữ-liệu)
3. [Console](#console)
4. [Domain Pack](#domain-pack)
5. [Đánh giá chất lượng](#đánh-giá-chất-lượng)
6. [Governance và quyền riêng tư](#governance-và-quyền-riêng-tư)
7. [Lớp AI](#lớp-ai)
8. [Triển khai và vận hành](#triển-khai-và-vận-hành)
9. [API](#api)
10. [Phát triển](#phát-triển)
11. [Lộ trình](#lộ-trình)

## Nguyên tắc

1. Không phụ thuộc EduOS hay OGC; không dùng chung database. Các hệ thống đó là tenant, gọi OIG qua API.
2. Có lớp governance ngay từ đầu: mọi request ra ngoài đều qua Policy Engine và được ghi audit.
3. Thêm nguồn và thêm ngành (Domain Pack) không cần sửa Core.
4. Mọi signal truy được về bằng chứng gốc: lần xuất hiện → tài liệu → lần thu thập (kèm hash) → quyết định policy.
5. Không thu thập Facebook hay mạng xã hội đóng, không đăng nhập thay người dùng, tôn trọng robots.txt và điều khoản của nền tảng. Nguồn cần credential chỉ dùng API chính thức.
6. OIG tách biệt với ADR-021 (Gateway Read Adapter) của EduOS.

## Luồng dữ liệu

```
nguồn ──► Policy Engine ──► Adapter.fetch ──► evidence (append-only, sha256)
            │ allow/deny → audit_log               │
            ▼                                       ▼
   robots · allowlist · SSRF ·             Adapter.parse → documents (dedup, phiên bản)
   rate limit · credential guard                    │  ngôn ngữ, simhash gần trùng
                                                    ▼  oig_source_subscribers()
                                  DomainPack.classify (theo tenant, transaction có RLS)
                                    quy tắc → AI (ngân sách tenant) → quy tắc dự phòng
                                                    │
                                                    ▼
                     signals ◄── signal_occurrences ──► documents ──► evidence
                                                    │
                              REST /v1 (API key của tenant) · Console
```

## Console

Giao diện web (React + TypeScript, thư mục `web/`) do Nginx của OIG phục vụ. Key được giữ trong `sessionStorage` của tab. Font tự host; console không gửi request ra bên thứ ba và chạy dưới CSP `default-src 'self'`.

### Tenant (đăng nhập bằng API key)

Giao diện theo bộ nhận diện "hồ sơ phân tích" (thiết kế duyệt trên canvas *OIG Console: giao diện mới cho tenant*): thanh menu xanh Bằng chứng (#0E6A61), chữ Mực #1D3B37 trên nền Giấy, Source Serif 4 cho nội dung phân tích và IBM Plex Sans cho giao diện (tự lưu trữ, đủ tiếng Việt). Vệt bút dạ vàng chỉ dùng cho dữ kiện kiểm chứng được: tiền, tỷ lệ, ngày, hạn chót.

| Trang | Nội dung |
| --- | --- |
| Bản tin | Một câu tóm tắt tuần (hoặc 30 ngày) sinh từ dữ liệu, ví dụ "Tuần này có 6 signal mới, nhiều nhất về học phí (3 tin), ở AIS và BIS HCMC; 1 tin tiêu cực về SSIS."; hàng **Cần bạn xác minh** (5 tin quan trọng nhất, xác nhận hoặc bác bỏ ngay tại chỗ); **Theo đối tượng**; **Tình trạng theo dõi** (nguồn, lần thu thập gần nhất, ngân sách AI) |
| Signal | Hộp thư: danh sách bên trái, khung đọc bên phải (tóm tắt, dữ kiện, phần trang thay đổi, chuỗi bằng chứng dạng dòng thời gian). Phím tắt <kbd>J</kbd>/<kbd>K</kbd> chuyển tin, <kbd>V</kbd> xác nhận, <kbd>R</kbd> bác bỏ, <kbd>X</kbd> chọn, <kbd>Enter</kbd> mở trang riêng. Xác nhận xong tin tự rời mục và mở tin kế tiếp. Chọn nhiều tin để xác nhận hoặc bác bỏ hàng loạt. Trên điện thoại, chạm vào tin để mở trang chi tiết |
| Thị trường | Ma trận đối tượng × chủ đề, 30/90/365 ngày |
| Nguồn | Nguồn tenant đang theo dõi |
| Sử dụng AI | Ngân sách và lượng token đã dùng trong tháng |

Số signal chờ xác minh hiện trên menu và cập nhật ngay khi xử lý.

### Quản trị (đăng nhập bằng Google tại `https://oig.eduos.vn`)

Quản trị viên bấm **Đăng nhập bằng Google** trên trang đăng nhập. Chỉ email có trong `OIG_ADMIN_EMAILS` và đã được Google xác minh mới vào được; mọi lần từ chối đều ghi audit. Admin token vẫn dùng được, nhưng **chỉ qua IAP tunnel** (localhost): trên domain public, OIG từ chối admin token kể cả khi đúng.

Quản trị chỉ thấy số đếm của tenant, không thấy nội dung signal của tenant (cách ly bằng RLS).

**Tổng quan** — trang đầu tiên sau khi đăng nhập: hoạt động 24 giờ qua, **Việc cần làm** (nguồn lỗi, tenant thiếu cấu hình, ngân sách AI sắp hết, Pack nháp hoặc chưa đánh giá; mỗi việc có liên kết tới chỗ xử lý), bảng tenant với mức sẵn sàng và lượng AI đã dùng, sức khoẻ nguồn.

**Nguồn**
- Thêm theo mẫu: Feed RSS/Atom, Website (tự tìm feed cùng host), Trang web (theo dõi thay đổi, có CSS selector), Subreddit, Tìm kiếm Reddit, Tìm kiếm Hacker News, Tìm kiếm GitHub. Thêm mẫu mới là thêm một mục trong `src/core/engine/templates.ts`.
- **Chạy thử trước khi lưu:** OIG cho xem quyết định policy, HTTP status và 5 mục mẫu. Lần chạy thử đi qua đầy đủ governance, chỉ ghi audit, không ghi evidence. Nguồn bị policy từ chối thì không lưu được.
- **Ngành:** nhãn tự do để nhóm nguồn (Giáo dục, Bất động sản, Ngoại ngữ…). Trang Nguồn nhóm và lọc theo ngành; tên ngành được gộp không phân biệt hoa thường. Ngành chỉ dùng để tổ chức, không ảnh hưởng thu thập hay Pack.
- **Thao tác hàng loạt:** gắn cho tenant + Pack, xếp ngành, tạm dừng / bật lại, xuất file.
- **Nhập từ file:** CSV (tên cột tiếng Việt hoặc tiếng Anh; bắt buộc `url`) hoặc JSON `oig.sources/v1`. Luôn xem trước từng dòng (Sẽ thêm / Đã có / Lỗi / Trùng trong file); nhập không bao giờ sửa nguồn đã có; có thể gắn luôn cho tenant + Pack.
- **Xuất file:** JSON `oig.sources/v1`, nhập lại được ở nơi khác. Các khoá cấu hình có dạng bí mật bị loại bỏ.
- **Trang chi tiết nguồn:** sửa tên, ngành, chu kỳ, khoảng cách giữa các request, thời hạn giữ nội dung gốc, ghi chú điều khoản, selector; gắn hoặc gỡ tenant; xem lịch sử thu thập, quyết định policy, tài liệu mới nhất. URL, loại và nhóm nguồn không sửa được (để chuỗi bằng chứng không bị lẫn).

**Nguồn gợi ý** — OIG tự tìm nguồn mới mỗi tuần (thứ Hai, 02:41) hoặc khi bấm *Tìm ngay*, từ ba chỗ:
1. Nguồn có trong danh sách `sources` của các Pack (đang bật hoặc nháp) mà chưa được thêm.
2. Trang được nhiều nguồn đang theo dõi dẫn link tới trong 30 ngày gần nhất (ưu tiên trang được nhiều nguồn *khác nhau* trích dẫn).
3. AI gợi ý theo ngành, tối đa 5 ngành đông nguồn nhất, tối đa 20.000 token mỗi lần, không tính vào ngân sách tenant.

Mỗi ứng viên được chạy thử qua đúng đường policy của thu thập thật (robots.txt, giới hạn tốc độ, chặn mạng nội bộ); chỉ trang trả về tin thật mới vào hàng chờ. Mạng xã hội, trang cần đăng nhập, rút gọn link, quảng cáo và kho file không bao giờ được gợi ý. Mỗi lần tìm thử tối đa 30 lượt; trang không dùng được được thử lại sau 30 ngày, trang đã *Bỏ qua* không bao giờ được gợi ý lại (có thể *Khôi phục*). **Không nguồn nào được thêm khi chưa có người bấm Nhận**; khi nhận có thể đổi tên, ngành, chọn feed khác của cùng trang và gắn luôn cho tenant + Pack.

**Tenant**
- **Mở tenant mới (wizard 6 bước):** thông tin → chọn Pack (chỉ Pack đang bật) → đối tượng theo dõi (có thể chép từ tenant khác) → nguồn (tự gợi ý nguồn cùng ngành đang hoạt động, dán thêm CSV) → ngân sách AI (ước tính từ lượng tin thực tế của các nguồn đã chọn) → xác nhận kèm cảnh báo. Mọi thứ được tạo trong **một transaction**: lỗi ở đâu cũng không để lại tenant hay nguồn dở dang. Key hiện một lần kèm lệnh kết nối mẫu.
- **Trang tenant** chia 4 tab: Tổng quan, Nguồn, Đối tượng theo dõi, API key.
- **Mức sẵn sàng** (tab Tổng quan), mỗi mục chưa đạt có nút xử lý ngay (Cấp key, Gắn nguồn, Đặt ngân sách AI, Mở Đánh giá…): đang hoạt động, hệ thống của tenant đã dùng key, đã gắn nguồn, nguồn chạy bình thường, đã khai báo đối tượng, ngân sách AI (còn hay đã hết), Pack đã có điểm đánh giá, đã có signal.
- Cấp và thu hồi API key (key chỉ hiện một lần; có thời điểm dùng gần nhất), đặt ngân sách AI.
- **Cấu hình Pack chung:** ví dụ danh sách trường theo dõi của SNA khai báo một lần, áp dụng cho mọi nguồn gắn với Pack đó. Cấu hình riêng của một nguồn ghi đè; "Bỏ cấu hình riêng" đưa nguồn về dùng cấu hình chung.
- **Ngừng hoạt động:** mọi key mất tác dụng ngay, OIG ngừng thu thập và phân tích cho tenant, dữ liệu được giữ. Kích hoạt lại được bất cứ lúc nào. Không xoá tenant qua console hay API.

**Pack** — xem [Domain Pack](#domain-pack).

**Đánh giá** — xem [Đánh giá chất lượng](#đánh-giá-chất-lượng).

**Audit** — mọi quyết định thu thập (cho phép, chặn, chờ lượt rate limit, thiếu cấu hình) và mọi thao tác quản trị.

## Domain Pack

Pack quyết định một tài liệu có ý nghĩa gì với một lĩnh vực: nói về đối tượng nào, chủ đề gì, sắc thái ra sao. Pack trả về signal; Core tự ghi signal kèm provenance. Pack không truy cập database.

| Pack | Loại | Mô tả |
| --- | --- | --- |
| `referral` | Có sẵn (code) | Link referral được đăng công khai (port từ claude-referral-scanner v2). Chỉ dùng mẫu nhận diện, không gọi AI. |
| `education` | Có sẵn (code) | Thị trường giáo dục: 11 chủ đề (8 tiêu chí đánh giá trường của SNA + tuyển sinh, học bổng, tuyển dụng), gán trường theo domain/tên gọi, so sánh thay đổi trang học phí, AI có quy tắc dự phòng. |
| `real-estate` | Khai báo (file) | Bất động sản: 9 chủ đề, 6 chủ đầu tư, bỏ qua tin rao có số điện thoại. |
| `education-market` | Khai báo (file) | Thị trường giáo dục dạng file (EduOS), 10 chủ đề. Pack `education` có sẵn vẫn dùng cho SNA. |
| `english-learning` | Khai báo (file) | Học tiếng Anh (OGC): trung tâm, ứng dụng, lịch thi và lệ phí, công nhận chứng chỉ. |
| `learning-centers` | Khai báo (file) | **Pack 03 Learning Market (OGC):** trung tâm và chuỗi đào tạo ngoài nhà trường (ngoại ngữ, kỹ năng, STEM/lập trình, luyện thi): khai trương, đóng cửa, nhượng quyền, học phí và khuyến mãi, chương trình mới, tuyển giáo viên, quy định dạy thêm, phản ánh chất lượng; 13 chuỗi theo dõi sẵn. |
| `ai-technology` | Khai báo (file) | AI và công nghệ (EduOS/OGC): mô hình, AI trong giáo dục, chính sách, an toàn. |
| `healthcare` | Khai báo (file) | Y tế ở cấp tổ chức; không xử lý thông tin bệnh nhân. |
| `ecommerce-retail` | Khai báo (file) | Thương mại điện tử và bán lẻ: phí sàn, thuế, khuyến mãi, hàng giả. |
| `tourism-hospitality` | Khai báo (file) | Du lịch và khách sạn: lượng khách, giá vé/phòng, đường bay, thị thực. |
| `expat-recruitment` | Khai báo (file) | Tuyển giáo viên nước ngoài cho trường: vị trí đối thủ tuyển, lương và phúc lợi, giấy phép lao động, visa; không lập hồ sơ cá nhân, loại bài đăng tìm việc. |
| `vn-university-scholarships` | Khai báo (file) | Học bổng đại học Việt Nam: loại, giá trị, hạn nộp, xét tuyển bằng IB/chứng chỉ quốc tế. |
| `us-university-scholarships` | Khai báo (file) | Học bổng du học Mỹ: need-based, merit, need-blind/need-aware cho học sinh quốc tế, hạn nộp, bài thi, visa F-1. |
| `finance-banking` | Khai báo (file) | Tài chính và ngân hàng: lãi suất, tín dụng, tỷ giá, quy định; không khuyến nghị đầu tư. |

Các file Pack khai báo nằm trong thư mục `packs/`; nhập qua Quản trị → Pack → Nhập Pack. Nguồn mẫu của các Pack dùng Dân trí, Tuổi Trẻ, Thanh Niên, CafeF, CafeLand (VnExpress chặn bot theo User-Agent nên đã bỏ khỏi các Pack từ bản 1.0.1).

### Pack dạng khai báo (`oig.pack/v1`)

Thêm ngành mới bằng một file JSON, không sửa OIG. File chỉ chứa dữ liệu: chủ đề và từ khoá, đối tượng theo dõi, từ khoá bắt buộc/loại trừ, hướng dẫn cho AI, quy tắc riêng tư, nguồn mẫu và tin mẫu có nhãn. OIG không chạy code hay biểu thức chính quy nào từ file; từ khoá được so khớp nguyên văn (không phân biệt hoa thường hay dấu, theo ranh giới từ). Chi tiết: [`docs/packs.md`](docs/packs.md).

Vòng đời:

1. **Nhập** (Pack → Nhập Pack): luôn kiểm tra trước; lỗi chỉ rõ vị trí trong file. Pack mới ở trạng thái **nháp**.
2. **Đánh giá:** Pack nháp chạy được trên bộ đánh giá nhưng chưa gắn được cho tenant.
3. **Bật cho tenant:** Pack xuất hiện khi gắn nguồn; trang tenant tự có ô khai báo đối tượng riêng. Worker nhận trong vòng 1 phút.
4. **Nâng cấp:** nhập file cùng `id`, `version` cao hơn. Pack đang bật mặc định quay về nháp để đánh giá lại (có tuỳ chọn giữ trạng thái bật). Mọi phiên bản được lưu.

### Pack dạng code

Cho logic không diễn đạt được bằng dữ liệu (ví dụ Pack Referral). Implement `DomainPack` trong `src/packs/<id>/index.ts` rồi thêm một dòng vào `src/packs/index.ts`. Muốn chấm điểm được thì implement thêm `evaluation`.

## Đánh giá chất lượng

Mỗi thay đổi về quy tắc, từ khoá hay prompt phải kèm một lần chạy trước và sau trên bộ đánh giá của ngành (quy ước trong ADR-001). Không có bước này thì "nâng cấp" chỉ là cảm giác.

- **Bộ đánh giá:** khoảng 100 tin thật, nội dung được chép cố định. Lấy mẫu ngẫu nhiên theo ngành (giới hạn số tin mỗi nguồn), thêm tay (ví dụ bình luận phụ huynh tự đọc được), hoặc nhập từ tin mẫu của Pack. Danh sách đối tượng theo dõi được chép từ tenant và giữ cố định trong bộ.
- **Gán nhãn:** liên quan hay không, đối tượng, chủ đề, sắc thái, tên sự kiện (để chấm khử trùng lặp). Có lựa chọn "Không chắc" (không tính điểm). Ctrl+Enter để lưu và sang tin tiếp.
- **Chạy:** chỉ quy tắc, hoặc có AI. Điểm gồm: liên quan (precision, recall, F1), đúng đối tượng (kèm cặp hay nhầm nhất), chủ đề (F1 tổng và từng chủ đề), sắc thái, bắt trùng (theo cặp). Mỗi lần chạy hiện mức tăng giảm so với lần trước cùng kiểu và liệt kê tin chuyển từ đúng sang sai hoặc ngược lại.
- **Chi phí:** lần chạy có AI không tính vào ngân sách tenant, có bộ nhớ đệm theo prompt (chạy lại prompt không đổi không tốn token), giới hạn 600.000 token mỗi lần.
- **Tải về:** JSON Lines, để lưu trữ hay phân tích ngoài.

## Governance và quyền riêng tư

Mọi request, kể cả từng bước redirect, đi qua `PolicyEngine.evaluate()`. Rule đầu tiên trả về deny sẽ thắng:

1. Nguồn phải đang bật.
2. Chỉ `http(s)`; không chấp nhận credential nằm trong URL.
3. Host phải đã đăng ký cho nguồn (hoặc nằm trong `config.allowedHosts`). Redirect sang host lạ bị chặn.
4. Thu thập bằng trình duyệt bị tắt.
5. Network guard chặn loopback, mạng private, link-local và metadata endpoint (chống SSRF). Địa chỉ được kiểm lại ngay lúc mở socket, nên DNS rebinding không vượt qua được.
6. robots.txt theo RFC 9309; lỗi 5xx hay lỗi mạng thì chặn (fail closed). Chỉ nguồn `authorized` (API chính thức, có ghi chú điều khoản) được bỏ qua robots.txt.
7. Rate limit theo host (mặc định 5 giây/request). Job bị dời lại, không thất bại.

Credential (header authorization/cookie) chỉ dùng cho nguồn `authorized`, nằm trong `.env`, và bị gỡ khỏi request nếu redirect sang host khác. Console chỉ cho biết provider nào đã đủ biến môi trường, không bao giờ hiển thị giá trị.

**Cách ly tenant** bằng PostgreSQL RLS (`app.tenant_id`). Role `oig_app` không có `BYPASSRLS`. Chỉ một số hàm `SECURITY DEFINER` hẹp được vượt RLS: tra API key, danh sách subscriber của nguồn, nguồn và tenant đang hoạt động, và các view quản trị chỉ trả về số đếm.

**Bằng chứng:** bảng evidence là append-only (ép bằng trigger). Retention chỉ xoá nội dung gốc; hash, URL và thời điểm thu thập được giữ.

**Dữ liệu cá nhân:** email và số điện thoại được che trước khi gửi cho AI và trong kết quả của Pack khai báo. Pack có thể bỏ hẳn tin chứa thông tin liên hệ (`privacy.skipIfContactInfo`), ví dụ tin rao bất động sản. Không theo dõi cá nhân; đối tượng theo dõi ở cấp tổ chức (trường, công ty, dự án). Lưu ý Luật Bảo vệ dữ liệu cá nhân (Luật 91/2025/QH15, hiệu lực từ 01/01/2026).

**Quy tắc ReDoS:** mẫu nhận diện do tenant nhập (Pack Referral) chạy trong `vm` với ngân sách 250 ms mỗi mẫu. Pack khai báo không nhận regex.

## Lớp AI

- Pack gọi `ctx.llm.complete({ task, prompt, ... })`. Kết quả: `ok` (kèm `cached`), `skipped` (`llm_disabled | budget_exhausted | near_duplicate | no_provider`) hoặc `error`. Khi không có AI, Pack dùng quy tắc; `payload.method` ghi rõ cách phân loại.
- Email và số điện thoại được che trước khi gửi; số tiền và ngày tháng giữ nguyên.
- Cache và sổ usage trong bảng `llm_calls`, cách ly theo tenant. Tài liệu gần trùng không gọi AI.
- **Mặc định tắt** (`llm_monthly_token_budget = 0`). Đặt ngân sách ở Tenant → Ngân sách AI. Mỗi tài liệu tốn khoảng 2.000–3.000 token.
- Provider hiện tại: **Groq** (`openai/gpt-oss-120b`). Retry cho 429 (tôn trọng `retry-after`) và 5xx; không retry 4xx. API key không xuất hiện trong log.

Thêm nhà cung cấp:

| Loại | Cách thêm |
| --- | --- |
| API tương thích OpenAI (OpenAI, DeepSeek, Together, OpenRouter, Mistral, vLLM, Ollama…) | Thêm một entry vào `PRESETS` trong `src/core/llm/providers/openai-compatible.ts`, hoặc dùng `OIG_LLM_PROVIDER=openai-compatible` + `OIG_LLM_BASE_URL` + `OIG_LLM_MODEL` |
| API riêng (Anthropic, Gemini…) | Tạo `src/core/llm/providers/<tên>.ts` implement `LlmProvider`, thêm một `case` trong `registry.ts` |

Cache key có chứa provider và model, nên đổi model thì cache cũ không bị dùng nhầm.

## Triển khai và vận hành

OIG chạy trên VM `ogc` (GCP, `asia-southeast1-c`), cùng máy với OGC nhưng là một Docker Compose project riêng (`oig`, thư mục `~/oig`): postgres, redis, migrate, api, worker, nginx. Nginx của OIG chỉ nghe ở `127.0.0.1:8088`.

**Cập nhật** (migration chạy tự động; worker tự nạp các Pack đã nhập):
```bash
cd ~/oig && git pull && sudo docker compose build && sudo docker compose up -d
```
> Chỉ chạy `docker compose` bên trong `~/oig`. Chạy nhầm thư mục có thể ảnh hưởng các stack khác trên VM.

**Public (`https://oig.eduos.vn`):** Nginx của host (TLS Let's Encrypt) proxy sang `127.0.0.1:8088` và luôn gắn header `X-OIG-Via: public`. Cấu hình mẫu: `deploy/public-proxy/oig.eduos.vn.conf`.

**Quản trị qua domain public (Google):**
- `/v1/auth/*`: đăng nhập Google (OIDC authorization code + PKCE S256, `state` dùng một lần trong 10 phút, `nonce`). Kiểm tra `iss`, `aud`, `exp`, `nonce`, `email_verified` và danh sách `OIG_ADMIN_EMAILS`. Rate limit 10 request/phút ở Nginx.
- Phiên là cookie `oig_admin` (HttpOnly, Secure, SameSite=Strict); DB chỉ lưu sha256 của cookie. Hết hạn sau 12 giờ, hoặc sau 120 phút không dùng. Đăng xuất thu hồi phiên ngay.
- `/v1/admin/*` từ public: không có cookie → 404 ở Nginx; có admin token → 401 (token không được nhận qua public); thao tác ghi bằng cookie phải kèm header `X-OIG-Admin: 1` (chống CSRF).
- Audit ghi `admin:<email>` cho mọi thao tác.

Tạo OAuth client: GCP Console → APIs & Services → Credentials → OAuth client ID → *Web application*, Authorized redirect URI `https://oig.eduos.vn/v1/auth/google/callback`. Điền `OIG_GOOGLE_CLIENT_ID`, `OIG_GOOGLE_CLIENT_SECRET`, `OIG_ADMIN_EMAILS`, `OIG_PUBLIC_URL` vào `.env`.

**Quản trị qua IAP tunnel (admin token, dự phòng)**, từ máy của bạn:
```bash
gcloud compute ssh ogc --zone asia-southeast1-c --tunnel-through-iap \
  --ssh-flag="-L 8088:127.0.0.1:8088" --ssh-flag="-N"
# rồi mở http://localhost:8088 và đăng nhập bằng admin token
```
Cần firewall rule cho IAP (`35.235.240.0/20`, tcp:22).

**Lệnh CLI** (chạy trong container api hoặc local):
```bash
npm run oig -- packs                                  # liệt kê Pack có sẵn
npm run oig -- collect-once <sourceId>                # thu thập đồng bộ một nguồn
npm run oig -- seed-referral <tenantId> [--include-github]
npm run oig -- llm-ping                               # kiểm tra kết nối AI
```

### Cấu hình (`.env`)

| Biến | Ý nghĩa |
| --- | --- |
| `DATABASE_URL` | Role ứng dụng `oig_app` (không BYPASSRLS), dùng cho api và worker |
| `DATABASE_ADMIN_URL` | Role chủ sở hữu `oig_owner`, chỉ dùng cho migration |
| `REDIS_URL` | Hàng đợi BullMQ và rate limit |
| `OIG_ADMIN_TOKEN` | Token quản trị, chuỗi ngẫu nhiên ≥ 32 ký tự (chỉ nhận qua IAP tunnel) |
| `OIG_API_RATE_PER_MIN` | Giới hạn request mỗi phút cho mỗi API key tenant (mặc định 300) |
| `OIG_PUBLIC_URL` | URL public, ví dụ `https://oig.eduos.vn` (dùng để dựng redirect URI) |
| `OIG_GOOGLE_CLIENT_ID`, `OIG_GOOGLE_CLIENT_SECRET` | OAuth client của Google cho đăng nhập quản trị |
| `OIG_ADMIN_EMAILS` | Danh sách email quản trị, phân cách bằng dấu phẩy. Để trống thì tắt đăng nhập Google |
| `OIG_USER_AGENT`, `OIG_FETCH_TIMEOUT_MS`, `OIG_FETCH_MAX_BYTES`, `OIG_DEFAULT_MIN_INTERVAL_MS` | Hành vi thu thập |
| `OIG_LLM_PROVIDER`, `OIG_LLM_API_KEY`, `OIG_LLM_MODEL`, `OIG_LLM_BASE_URL`, `OIG_LLM_TIMEOUT_MS` | AI (`none` mặc định, `groq`, `openai`, `openai-compatible`) |
| `REDDIT_CLIENT_ID`, `REDDIT_CLIENT_SECRET`, `REDDIT_USER_AGENT` | Reddit Data API (OAuth app-only) |
| `GITHUB_TOKEN` | GitHub Search API |
| `POSTGRES_PASSWORD`, `OIG_OWNER_PASSWORD`, `OIG_APP_PASSWORD` | Chỉ dùng cho Docker Compose |

Mọi bí mật chỉ nằm trong `.env`, không commit, không in ra log.

## API

**Hệ thống của tenant (EduOS, OGC) dùng Consumer API `/v2`** — hợp đồng ổn định, công bố tại `/v2/openapi.json`, xem [docs/integration.md](docs/integration.md). `/v1` bên dưới phục vụ console OIG.

Xác thực bằng `Authorization: Bearer <key>`. Key tenant có scope `signals:read` và/hoặc `signals:write`. `/v1/admin/*` dùng phiên Google (cookie) hoặc admin token (chỉ qua IAP tunnel).

### Đăng nhập quản trị

| Method | Path | Mô tả |
| --- | --- | --- |
| GET | `/v1/auth/config` | Đăng nhập Google có bật không |
| GET | `/v1/auth/google/start?returnTo=#/admin…` | Chuyển sang Google |
| GET | `/v1/auth/google/callback` | Google gọi lại; tạo phiên rồi chuyển về console |
| GET | `/v1/auth/me` | Email của phiên hiện tại |
| POST | `/v1/auth/logout` | Thu hồi phiên (cần `X-OIG-Admin: 1`) |

### Tenant

| Method | Path | Mô tả |
| --- | --- | --- |
| GET | `/health` | Tình trạng database |
| GET | `/v1/me` | Tenant hiện tại |
| GET | `/v1/packs` | Domain Pack đang bật |
| GET | `/v1/sources` | Nguồn tenant đang theo dõi (kèm ngành) |
| GET | `/v1/stats` | Số liệu tổng quan |
| GET | `/v1/usage/llm` | Ngân sách và usage AI tháng này |
| GET | `/v1/packs/education/matrix` | Ma trận trường × chủ đề |
| GET | `/v1/signals` | Lọc `pack, type, status, since, postedWithinHours, school` (trường hoặc đối tượng), `topic`; phân trang `limit, cursor` |
| GET | `/v1/signals/:id` | Signal + chuỗi provenance |
| GET | `/v1/briefing?days=7` | Bản tin: câu tóm tắt (các đoạn cần tô vàng được đánh dấu), hàng chờ xác minh, theo đối tượng, tình trạng |
| POST | `/v1/signals/bulk` | Xác nhận / bác bỏ nhiều signal (`ids`, `status`, `note`), mỗi signal một dòng audit |
| PATCH | `/v1/signals/:id` | Xác minh: `unverified / verified / rejected / expired` (có audit) |
| GET | `/v1/signals/changes?after=&limit=&pack=` | Nguồn thay đổi theo con trỏ (đọc bù, đồng bộ lần đầu) |
| GET | `/v1/organizations`, `/v1/organizations/:id` | Tìm tổ chức theo vị trí và loại hình (xem `docs/integration.md`) |
| GET / POST | `/v1/webhooks` | Webhook của tenant (scope `webhooks:manage`); secret chỉ hiện một lần |
| PATCH / DELETE | `/v1/webhooks/:id` | Sửa bộ lọc, bật / tắt, xoá |
| POST | `/v1/webhooks/:id/test`, `/v1/webhooks/:id/rotate-secret` | Gửi thử (`ping`), đổi secret |
| GET | `/v1/webhooks/deliveries` | Nhật ký gửi; `POST /v1/webhooks/deliveries/:id/redeliver` để gửi lại |

Webhook ký HMAC-SHA256 (`OIG-Signature: t=…,v1=…`), thử lại 7 lần trong khoảng 45 giờ, tự tắt khi nhận `410` hoặc lỗi 50 lần liên tiếp. Hướng dẫn đầy đủ cho hệ thống nhận: [docs/integration.md](docs/integration.md). Quản trị quản lý cùng các webhook ở `/v1/admin/tenants/:id/webhooks` (tab **Tích hợp** của trang tenant).

### Quản trị: tenant

| Method | Path | Mô tả |
| --- | --- | --- |
| GET | `/v1/admin/home` | Tổng quan quản trị: hoạt động 24h, việc cần làm, tenant, nguồn, Pack (chỉ số đếm) |
| GET, POST | `/v1/admin/tenants` | Danh sách (chỉ số đếm); tạo tenant + key đầu tiên |
| GET | `/v1/admin/onboarding/suggest?packs=` | Gợi ý cho wizard: nguồn cùng ngành kèm tình trạng và lượng tin/ngày, tenant để chép cấu hình |
| POST | `/v1/admin/onboarding/estimate` | Ước tính ngân sách AI cho một tập nguồn |
| POST | `/v1/admin/onboarding` | Mở tenant trọn gói trong một transaction: tenant, key, cấu hình Pack, nguồn mới (CSV), gắn nguồn, ngân sách |
| GET, PATCH | `/v1/admin/tenants/:id` | Chi tiết kèm `readiness`; đổi tên, `status: active / suspended` |
| POST | `/v1/admin/tenants/:id/api-keys` | Cấp thêm key |
| POST | `/v1/admin/tenants/:id/api-keys/:prefix/revoke` | Thu hồi key |
| PUT | `/v1/admin/tenants/:id/llm-budget` | Ngân sách token AI mỗi tháng (0 = tắt) |
| PUT | `/v1/admin/tenants/:id/packs/:packId` | Cấu hình Pack chung của tenant |
| POST | `/v1/admin/tenants/:id/subscriptions` | Gắn một nguồn + Pack |
| POST | `/v1/admin/tenants/:id/subscriptions/bulk` | `add / remove / clear_override` cho nhiều nguồn |
| DELETE | `/v1/admin/tenants/:id/subscriptions/:sourceId/:packId` | Gỡ nguồn |

### Quản trị: nguồn

| Method | Path | Mô tả |
| --- | --- | --- |
| GET, POST | `/v1/admin/sources` | Danh sách kèm tình trạng và ngành; đăng ký nguồn |
| GET, PATCH | `/v1/admin/sources/:id` | Chi tiết; sửa tên, ngành, chu kỳ, retention, điều khoản, config, bật/tắt |
| POST | `/v1/admin/sources/:id/collect` | Đưa vào hàng đợi thu thập |
| POST | `/v1/admin/sources/bulk` | Nhiều nguồn: `enabled` và/hoặc `sector` |
| POST | `/v1/admin/sources/import` | Nhập CSV / `oig.sources/v1` (`dryRun` mặc định true; `rows`, `defaultSector`, `attach`) |
| GET | `/v1/admin/sources/export` | Xuất `oig.sources/v1` (tất cả hoặc `?ids=`) |
| GET | `/v1/admin/catalog` | Mẫu nguồn, Pack đang bật, ngành, tình trạng credential |
| POST | `/v1/admin/templates/:id/draft` | Bản nháp nguồn từ mẫu |
| POST | `/v1/admin/discover` | Tìm feed của một website |
| POST | `/v1/admin/probe` | Chạy thử bản nháp (không ghi evidence) |
| GET | `/v1/admin/audit` | Audit hệ thống |

### Quản trị: nguồn gợi ý

| Method | Path | Mô tả |
| --- | --- | --- |
| GET | `/v1/admin/suggestions?status=pending\|accepted\|dismissed\|unusable` | Hàng chờ, số đếm theo trạng thái, lần tìm gần nhất |
| POST | `/v1/admin/suggestions/run` | Tìm ngay (chạy trong worker) |
| POST | `/v1/admin/suggestions/:id/accept` | `{name?, sector?, url?, fetchIntervalMinutes?, attach?: {tenantId, packId}}` |
| POST | `/v1/admin/suggestions/:id/dismiss` | `{note?}`; không gợi ý lại |
| POST | `/v1/admin/suggestions/:id/restore` | Đưa gợi ý đã bỏ qua về hàng chờ |

### Quản trị: Pack

| Method | Path | Mô tả |
| --- | --- | --- |
| GET | `/v1/admin/packs` | Pack có sẵn và Pack khai báo, kèm số tenant/nguồn/signal |
| POST | `/v1/admin/packs/import` | Nhập hoặc nâng cấp `oig.pack/v1` (`dryRun`, `importSources`, `createEvalSet`, `keepActive`) |
| GET | `/v1/admin/packs/:id` | Chi tiết, lịch sử phiên bản, bộ đánh giá |
| POST | `/v1/admin/packs/:id/status` | `active / disabled / draft` |
| GET | `/v1/admin/packs/:id/export` | Tải file Pack |

### Quản trị: đánh giá

| Method | Path | Mô tả |
| --- | --- | --- |
| GET | `/v1/admin/eval/packs` | Pack chấm điểm được (gồm cả Pack nháp) |
| GET, POST | `/v1/admin/eval/sets` | Danh sách; tạo bộ (`fromTenantId` để chép danh sách đối tượng) |
| GET, PATCH, DELETE | `/v1/admin/eval/sets/:id` | Chi tiết (tin, lần chạy, schema nhãn); sửa; xoá |
| POST | `/v1/admin/eval/sets/:id/sample` | Lấy mẫu tin thật (`sector, sourceIds, days, limit, perSource`) |
| POST | `/v1/admin/eval/sets/:id/items` | Thêm tin thủ công |
| GET, DELETE | `/v1/admin/eval/items/:id` | Xem; bỏ tin khỏi bộ |
| PUT, DELETE | `/v1/admin/eval/items/:id/label` | Gán; xoá nhãn |
| POST | `/v1/admin/eval/sets/:id/runs` | Chạy (`mode: rules / llm`, `note`) |
| GET | `/v1/admin/eval/runs/:id` | Kết quả, kèm dự đoán từng tin |
| GET | `/v1/admin/eval/sets/:id/export` | Tải JSON Lines |

## Phát triển

Yêu cầu Node 22+, PostgreSQL 16, Redis.

```bash
cp .env.example .env            # điền mật khẩu + OIG_ADMIN_TOKEN
npm ci && (cd web && npm ci)
# Postgres: tạo 2 role như deploy/postgres-init.sh, rồi:
npm run migrate                 # dùng DATABASE_ADMIN_URL
npm run dev:api                 # :8080
npm run dev:worker
cd web && npm run dev           # Vite, proxy /v1 sang :8080
```

Hoặc cả stack: `docker compose up -d --build` (Nginx ở `127.0.0.1:8088`).

### Cấu trúc

```
src/
├── core/
│   ├── types.ts          Contract: SourceAdapter, DomainPack, PackEvaluation, PolicyDecision
│   ├── governance/       Policy Engine, robots.txt (RFC 9309), rate limiter, network guard
│   ├── collection/       Raw fetcher + guarded client (credential guard, redirect)
│   ├── intelligence/     Nhận diện ngôn ngữ, simhash
│   ├── llm/              Client (che dữ liệu cá nhân, cache, ngân sách), provider, registry
│   ├── engine/           Mẫu nguồn, tìm feed, chạy thử, đọc/ghi file nguồn
│   ├── eval/             Chấm điểm và chạy bộ đánh giá
│   ├── store/            evidence, documents, signals, audit, sources
│   └── pipeline/         collect, process, maintenance
├── adapters/             rss, http-page, api/ (reddit, hn-algolia, github-search)
├── packs/
│   ├── referral/         Pack có sẵn
│   ├── education/        Pack có sẵn (Pack 02)
│   └── declarative/      Schema oig.pack/v1, bộ máy dùng chung, nạp từ database
├── api/                  Express: /v1 (tenant), /v1/admin (tenant, nguồn, Pack, đánh giá)
├── cli/                  migrate, oig
└── worker.ts             BullMQ: thu thập, xử lý, bảo trì, nạp lại Pack
web/                      Console (React 19 + Vite)
migrations/               001–009: schema, RLS, hàm định nghĩa hẹp
packs/                    File Pack mẫu
deploy/                   Nginx (console + chặn admin), proxy public, khởi tạo Postgres
docs/                     ADR, định dạng Pack
```

### Mở rộng không sửa Core

- **Adapter mới:** implement `SourceAdapter` trong `src/adapters/x.ts`, thêm một dòng vào `src/adapters/index.ts`. Adapter chỉ gọi mạng qua `ctx.fetch` (đã qua governance).
- **Mẫu nguồn mới:** thêm một mục trong `src/core/engine/templates.ts`.
- **Ngành mới:** viết file `oig.pack/v1` và nhập qua console. Chỉ viết Pack bằng code khi cần logic riêng.
- **Nhà cung cấp AI mới:** xem [Lớp AI](#lớp-ai).

### Test

```bash
npm run test:unit
# Integration (Postgres thật, role ứng dụng + role chủ sở hữu):
OIG_TEST_DATABASE_URL=postgres://oig_app:...@localhost/oig_test \
OIG_TEST_DATABASE_ADMIN_URL=postgres://oig_owner:...@localhost/oig_test npm test
```

Integration test kiểm tra, trong số khác: chuỗi provenance, dedup khi thu thập lại, phiên bản mới khi nội dung đổi, **đọc/ghi chéo tenant bị RLS chặn**, robots chặn, redirect sang host lạ, evidence append-only, ngừng hoạt động tenant, nhập nguồn, vòng đời Pack khai báo, và chạy bộ đánh giá (kể cả không tính token vào tenant).

## S5 – Consumer Integration & Intelligence Delivery

| # | Tiêu chí | Cách đáp ứng | Test |
| --- | --- | --- | --- |
| 1 | API key độc lập cho EduOS và OGC | Mỗi hệ thống là một tenant, key riêng (nhãn, quyền, thu hồi riêng); thu hồi key này không ảnh hưởng key khác | AC1 |
| 2 | Đọc signal theo Pack, thời gian, trạng thái | `GET /v2/signals?pack=&from=&to=&status=a,b` (+ `entity`, `topic`) | AC2 |
| 3 | Provenance đầy đủ | `GET /v2/signals/:id`: bài gốc, nguồn, lần thu thập (mã băm), quyết định policy | AC3 |
| 4 | Không đọc được dữ liệu tenant khác | RLS ở database; id của tenant khác trả 404, kể cả khi sửa | AC4 |
| 5 | Phân trang và rate limit | Con trỏ opaque; quota theo key (Redis), header `RateLimit-*`, `429` + `Retry-After`; thêm giới hạn theo IP ở Nginx | AC5 |
| 6 | Integration test với hai consumer | `test/integration/s5-consumers.test.ts`: EduOS (SNA) và OGC chỉ dùng HTTP | toàn bộ |
| 7 | Consumer không cần biết database | DTO zod strict (`consumer-contract.ts`), OpenAPI sinh từ cùng schema; test chặn mọi khoá kiểu cột; payload webhook cùng dạng `Signal` | AC7 |

## Lộ trình

| Giai đoạn | Trạng thái |
| --- | --- |
| S0 Kiến trúc, ADR | Xong |
| S1 Thu thập + governance | Đạt (nguồn thật trên VM OGC) |
| S2 Evidence và chuẩn hoá | Đạt |
| S3 Intelligence (ngôn ngữ, gần trùng, AI) | Đạt (Groq) |
| S4 Pack Referral | Đang chạy (Hacker News); Reddit chờ credential |
| Pack 02 Giáo dục | Đang chạy thử cho SNA |
| Nhập nguồn, ngành, bộ đánh giá, Pack khai báo | Xong |
| S5 Consumer Integration & Intelligence Delivery | Đạt phía OIG: Consumer API `/v2` + OpenAPI, quota theo key, 7 tiêu chí có test (`test/integration/s5-consumers.test.ts`); phần code trong EduOS / OGC hoãn theo quyết định của chủ dự án |
| S6 Webhooks và cảnh báo | Xong (webhook ký HMAC, thử lại, lọc theo Pack / điểm; cảnh báo qua webhook) |
| Nguồn gợi ý tự động | Xong |
| Pack 03 Learning Market (OGC) | Xong (`learning-centers`); cần bộ đánh giá từ tin thật trước khi bật |

Việc tiếp theo, theo thứ tự (cần bộ đánh giá trước):
1. Phân loại theo tầng: quy tắc trước, chỉ gọi AI cho phần mơ hồ, để giữ ngân sách token.
2. Gom tin cùng sự kiện giữa các báo (simhash hiện chỉ bắt được bản gần như sao chép).
3. Độ tin cậy khi gán đối tượng (khớp domain chắc hơn nhắc tên).
4. `ETag` / `If-Modified-Since` và tự giãn chu kỳ khi nguồn ít cập nhật.
5. Phát hiện xu hướng (so với mức nền theo tuần) và chấm điểm nguồn theo tỷ lệ signal hữu ích.
