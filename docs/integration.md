# Tích hợp OIG vào hệ thống của tenant (EduOS, OGC, …)

Hệ thống của tenant chỉ dùng **Consumer API `/v2`** và webhook. Hợp đồng (contract) được công bố tại `GET https://oig.eduos.vn/v2/openapi.json` (OpenAPI 3.1, sinh từ chính schema mà code dùng). Không phụ thuộc cấu trúc database của OIG; `/v1` dành cho console OIG và có thể đổi.

| Endpoint | Mô tả |
| --- | --- |
| `GET /v2/me` | Tenant, quyền của key, giới hạn request |
| `GET /v2/packs` | Pack tenant đang dùng |
| `GET /v2/signals?pack=&status=verified,unverified&from=&to=&entity=&topic=&limit=&cursor=` | Danh sách, mới nhất trước; `from`/`to` là thời điểm sự kiện (ISO 8601); phân trang bằng `nextCursor` |
| `GET /v2/signals/:id` | Signal + toàn bộ chuỗi bằng chứng: bài gốc, nguồn, lần thu thập (mã băm nội dung), quyết định policy |
| `GET /v2/signals/changes?after=&limit=&pack=` | Nguồn thay đổi theo con trỏ |
| `GET /v2/organizations?q=&kind=&subtype=&tag=&province=&district=&near=lat,lng&radiusKm=&sort=&limit=&offset=` | Tìm tổ chức theo vị trí và loại hình (`organizations:read`) |
| `GET /v2/organizations/{id}` | Chi tiết + số signal liên quan (qua `entityKey`) |
| `POST /v2/organizations/import` | Nhập ≤ 300 tổ chức, cùng `source`+`sourceRef` thì cập nhật (`organizations:write`) |
| `DELETE /v2/organizations/{id}` | Xóa (`organizations:write`) |
| `PATCH /v2/signals/:id` | `{status: verified \| rejected \| unverified, note}` (quyền `signals:write`) |

Lỗi luôn có dạng `{"error": {"code": "...", "message": "..."}}`. Id của tenant khác trả `404` như id không tồn tại. Mỗi key có giới hạn request riêng (mặc định 300/phút): header `RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset`; vượt thì `429` kèm `Retry-After`.

OIG đưa signal tới hệ thống của tenant bằng hai đường bổ sung cho nhau:

| Đường | Khi nào dùng |
| --- | --- |
| **Webhook** (OIG đẩy) | Biết ngay khi có signal mới hoặc signal đổi trạng thái. |
| **Nguồn thay đổi** `GET /v2/signals/changes` (tenant kéo) | Đọc bù những gì lỡ khi hệ thống nhận tạm ngừng; đồng bộ lần đầu. |

Cách làm khuyến nghị: nhận webhook để cập nhật tức thời, và chạy một job định kỳ (ví dụ 15 phút) đọc nguồn thay đổi từ con trỏ đã lưu. Cả hai đều idempotent theo `signal.id`, nên nhận trùng không sao.

## 1. Key tích hợp

Quản trị OIG → Tenant → tab **Tích hợp** → *Cấp key tích hợp*. Key có quyền `signals:read`, `signals:write` (xác nhận / bác bỏ signal từ hệ thống của tenant), `webhooks:manage`, `organizations:read` và `organizations:write` (tìm và nhập danh bạ tổ chức). Key chỉ hiện một lần; lưu vào biến môi trường của hệ thống nhận, ví dụ `OIG_API_KEY`.

## 2. Webhook

Đăng ký trong tab **Tích hợp** (hoặc `POST /v1/webhooks` bằng key tích hợp). Địa chỉ phải là `https://` công khai; OIG không gửi vào mạng nội bộ và không đi theo redirect. Secret (`whsec_…`) chỉ hiện một lần.

Mỗi lần gửi là `POST` với:

| Header | Ý nghĩa |
| --- | --- |
| `OIG-Event` | `signal.created`, `signal.status_changed` hoặc `ping` |
| `OIG-Delivery` | ID lần gửi; trùng ID nghĩa là gửi lại, bỏ qua được |
| `OIG-Signature` | `t=<unix giây>,v1=<hex HMAC-SHA256 của "<t>.<raw body>" với secret>` |

Body:
```json
{
  "id": "<delivery id>",
  "event": "signal.created",
  "createdAt": "2026-11-28T09:16:02.120Z",
  "data": {
    "signal": {
      "id": "…", "packId": "education", "type": "entity_update", "label": "SSIS công bố học phí…",
      "score": 0.8, "status": "unverified", "statusNote": null, "statusChangedAt": null,
      "firstSeenAt": "…", "lastSeenAt": "…", "eventAt": "…", "occurrences": 1, "changeSeq": 1042,
      "payload": { "entity": "ssis", "topics": ["tuition"] }
    },
    "previousStatus": null
  }
}
```

`data.signal` có đúng dạng `Signal` của `/v2`. Bằng chứng (bài gốc, nguồn, bản lưu) không nằm trong webhook; gọi `GET /v2/signals/:id` khi cần hiển thị.

**Kiểm tra chữ ký** (bắt buộc; dùng raw body, không parse rồi stringify lại):
```ts
import { createHmac, timingSafeEqual } from 'node:crypto';
export function verify(secret: string, header: string, rawBody: string, now = Date.now() / 1000) {
  const p = Object.fromEntries(header.split(',').map((x) => x.trim().split('=')));
  const t = Number(p.t);
  if (!p.v1 || !Number.isFinite(t) || Math.abs(now - t) > 300) return false;
  const want = createHmac('sha256', secret).update(`${t}.${rawBody}`).digest();
  const got = Buffer.from(p.v1, 'hex');
  return got.length === want.length && timingSafeEqual(got, want);
}
```

**Trả lời:** `2xx` trong 10 giây là thành công. Mã khác hoặc hết giờ: OIG gửi lại sau 1 phút, 5 phút, 30 phút, 2 giờ, 6 giờ, 12 giờ, 24 giờ (8 lần, khoảng 45 giờ). `410 Gone` tắt webhook ngay; lỗi 50 lần liên tiếp cũng tắt webhook. Bật lại trong tab Tích hợp; nhật ký gửi cho phép *Gửi lại* từng lần.

Bộ lọc mỗi webhook: loại sự kiện, chỉ một số Pack, chỉ signal có điểm từ một ngưỡng (dùng làm "cảnh báo" cho tin quan trọng).

## 3. Nguồn thay đổi

```
GET /v2/signals/changes?after=<con trỏ>&limit=100[&pack=education]
→ { "data": [ { …signal, "changeSeq": 1042 } ], "next": 1042, "hasMore": false }
```
Mỗi signal được tạo, đổi trạng thái, có thêm bằng chứng hoặc đổi nội dung sẽ xuất hiện lại với `change_seq` mới. Lưu `next` sau khi xử lý xong trang; gọi tiếp khi `hasMore` là `true`. Lần đầu dùng `after=0`.

## 4. Xác nhận / bác bỏ từ hệ thống của tenant

`PATCH /v2/signals/:id { "status": "verified" | "rejected", "note": "…" }`. Thay đổi này cũng phát `signal.status_changed`, nên mọi hệ thống khác của tenant đều thấy.

## Tìm tổ chức theo vị trí và loại hình

Danh bạ tổ chức (trường, dự án, công ty…) của tenant. Chỉ `name` là bắt buộc; `kind`, `subtype`, `tags` là chữ tự do nên thêm ngành mới không cần đổi schema.

- **Không phân biệt dấu**: `q=quoc te` khớp "Quốc tế".
- **Địa danh linh hoạt**: `TP.HCM`, `Sài Gòn`, `Hồ Chí Minh` là một; `Quận 7`, `Q7`, `7` là một.
- **Bán kính**: `near=10.73,106.72&radiusKm=5` trả kết quả gần nhất trước kèm `distanceKm` (tối đa 500 km).
- **Nhiều giá trị**: `kind=school,kindergarten` khớp bất kỳ.
- **Liên kết signal**: đặt `entityKey` = id trong `payload.entity`, rồi lấy tin bằng `GET /v2/signals?entity=<entityKey>`.
- **Nhập lặp an toàn**: cùng (`source`, `sourceRef`) thì cập nhật; thiếu `sourceRef` thì tự sinh từ tên + địa chỉ + tọa độ. Dòng sai được báo theo chỉ số, dòng đúng vẫn lưu.
- **Không lưu liên hệ**: email và số điện thoại trong `attrs`, `address`, `aliases`, `tags` bị từ chối.

```
curl -H "Authorization: Bearer $KEY" \
  "https://oig.eduos.vn/v2/organizations?kind=school&subtype=international&province=TP.HCM&near=10.73,106.72&radiusKm=10"
```

### Nhập từ CSV

```
npm run oig -- import-orgs <tenantId> danh-sach.csv --dry-run    # chạy thử, chưa ghi
npm run oig -- import-orgs <tenantId> danh-sach.csv [--source ten-nguon]
```

Tiêu đề cột tiếng Việt hoặc tiếng Anh, không phân biệt dấu: `Tên`, `Loại hình`, `Loại phụ`, `Tỉnh/thành`, `Quận/huyện`, `Phường/xã`, `Địa chỉ`, `Vĩ độ`, `Kinh độ`, `Thẻ` (cách nhau bằng `;` hoặc `|`), `Website`, `Mã` (làm `sourceRef`). Chỉ cột tên là bắt buộc. Dấu phân cách `,` hoặc `;` tự nhận từ dòng tiêu đề; tọa độ viết `10,7296` hay `10.7296` đều được. Cột không nhận ra bị bỏ qua và được báo; dòng lỗi được báo theo số dòng, dòng đúng vẫn nhập. Nhập lại cùng file chỉ cập nhật, không nhân đôi.

### Lấp danh bạ từ OpenStreetMap

Không cần có sẵn danh sách: lấy trường học, mầm non, cao đẳng, đại học và trường ngoại ngữ quanh một điểm từ OpenStreetMap (© OpenStreetMap contributors, giấy phép ODbL).

```
# chạy thử, chưa ghi gì
node dist/cli/oig.js seed-orgs-osm <tenantId> --near 10.7594,106.7063 --radius-km 5 --province "TP.HCM" --district "Quận 7" --dry-run
# nhập thật
node dist/cli/oig.js seed-orgs-osm <tenantId> --near 10.7594,106.7063 --radius-km 5 --province "TP.HCM" --district "Quận 7"
```

- `--kind school,kindergarten,college,university,language_school` để lọc loại (mặc định lấy cả năm).
- Bán kính tối đa 15 km, mỗi lần chạy gọi Overpass một lần. Nếu máy chủ công cộng quá tải (502/503/504/429) hoặc không truy cập được, lệnh tự chuyển sang máy chủ dự phòng; nếu cả hai đều lỗi thì chờ vài phút rồi chạy lại.
- OSM thường thiếu quận/huyện nên `--province` và `--district` điền cho mọi kết quả; chỉ dùng khi bán kính nằm gọn trong khu vực đó, nếu không hãy chạy từng quận với bán kính nhỏ.
- Nhập lặp an toàn: mỗi đối tượng OSM có `sourceRef` riêng (`node/123`), chạy lại chỉ cập nhật.
- `subtype` `international` / `bilingual` chỉ là suy đoán từ tên ("quốc tế", "song ngữ", "international"), `confidence` thấp hơn (0,5), và `attrs.subtypeSource` ghi rõ. Hãy rà lại.
- Không đọc số điện thoại hay email từ OSM. Console hiện dòng ghi nguồn OpenStreetMap khi kết quả có dữ liệu từ đây.
- Tự đặt máy chủ Overpass bằng `OIG_OVERPASS_URL` (nhiều địa chỉ cách nhau bằng dấu phẩy, thử lần lượt).
