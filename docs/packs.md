# Domain Pack dạng khai báo (`oig.pack/v1`)

Một Pack là một file JSON. File chỉ chứa dữ liệu: OIG không chạy code hay biểu
thức chính quy nào từ file. Từ khoá được so khớp nguyên văn, không phân biệt hoa
thường hay dấu, theo ranh giới từ. Ví dụ đầy đủ: [`packs/real-estate.json`](../packs/real-estate.json).

## Vòng đời

1. **Nhập** (Quản trị → Pack → Nhập Pack): luôn kiểm tra trước; lỗi được chỉ rõ
   theo đường dẫn trường. Pack mới ở trạng thái **nháp**.
2. **Đánh giá**: Pack nháp chạy được trên bộ đánh giá (tin mẫu trong file, hoặc
   lấy mẫu tin thật theo ngành), nhưng chưa gắn được cho tenant.
3. **Bật**: Pack xuất hiện khi gắn nguồn cho tenant; worker nhận trong vòng 1 phút.
4. **Nâng cấp**: nhập file cùng `id`, `version` cao hơn. Pack đang bật mặc định
   quay về nháp để chạy lại đánh giá; chọn "Giữ trạng thái bật" nếu muốn áp dụng
   ngay. Mọi phiên bản được lưu lại.

## Trường

| Trường | Ý nghĩa |
|---|---|
| `format`, `id`, `version`, `name` | Bắt buộc. `id` không trùng Pack có sẵn (`education`, `referral`). |
| `sector` | Ngành gán cho nguồn mẫu. |
| `entityLabel`, `entities[]` | Đối tượng theo dõi: `name`, `domains[]`, `aliases[]`. Bài từ domain của đối tượng thắng; sau đó là tên nhắc nhiều nhất. Tenant thêm đối tượng riêng trong cấu hình Pack (`Tên \| domain \| tên gọi khác`). |
| `market` | Tin về cả thị trường: nhắc từ 2 đối tượng trở lên, hoặc có `keywords`. `topics` giới hạn chủ đề được tạo signal. |
| `topics[]` | `id`, `label`, `keywords[]`, `hint` (cho AI). Từ khoá ở tiêu đề tính gấp đôi; một lần nhắc thoáng qua trong thân bài chưa đủ. |
| `relevance` | `requireAny`: phải có ít nhất một từ, không thì bỏ qua (không tốn token); tin đăng trên chính domain của một đối tượng theo dõi luôn được xét. `exclude`: có là bỏ. |
| `sentiment` | Từ khoá tích cực/tiêu cực cho chế độ quy tắc. |
| `privacy.skipIfContactInfo` | Bỏ qua tin có số điện thoại hoặc email (tin rao, môi giới). Kết quả luôn được che số điện thoại và email. |
| `llm` | `enabled`, `instructions` (ai dùng, quan tâm gì), `importance` (thế nào là mức 1–3). AI dùng ngân sách của tenant; lỗi hoặc hết ngân sách thì dùng quy tắc. |
| `sources[]` | Nguồn mẫu, cùng định dạng file nguồn `oig.sources/v1`. Nguồn đã có không bị sửa. |
| `evaluation.items[]` | Tin mẫu có nhãn (`title`, `body`, `label`), nhập thành một bộ đánh giá. |
