# Tích hợp OIG vào hệ thống của tenant (EduOS, OGC, …)

OIG đưa signal tới hệ thống của tenant bằng hai đường bổ sung cho nhau:

| Đường | Khi nào dùng |
| --- | --- |
| **Webhook** (OIG đẩy) | Biết ngay khi có signal mới hoặc signal đổi trạng thái. |
| **Nguồn thay đổi** `GET /v1/signals/changes` (tenant kéo) | Đọc bù những gì lỡ khi hệ thống nhận tạm ngừng; đồng bộ lần đầu. |

Cách làm khuyến nghị: nhận webhook để cập nhật tức thời, và chạy một job định kỳ (ví dụ 15 phút) đọc nguồn thay đổi từ con trỏ đã lưu. Cả hai đều idempotent theo `signal.id`, nên nhận trùng không sao.

## 1. Key tích hợp

Quản trị OIG → Tenant → tab **Tích hợp** → *Cấp key tích hợp*. Key có quyền `signals:read`, `signals:write` (xác nhận / bác bỏ signal từ hệ thống của tenant) và `webhooks:manage`. Key chỉ hiện một lần; lưu vào biến môi trường của hệ thống nhận, ví dụ `OIG_API_KEY`.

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
      "score": 0.8, "status": "unverified", "statusNote": null, "payload": { "entity": "ssis", "topics": ["tuition"] },
      "firstSeenAt": "…", "lastSeenAt": "…", "eventAt": "…", "occurrences": 1, "changeSeq": 1042
    },
    "previousStatus": null
  }
}
```

Bằng chứng (bài gốc, nguồn, bản lưu) không nằm trong webhook; gọi `GET /v1/signals/:id` khi cần hiển thị.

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
GET /v1/signals/changes?after=<con trỏ>&limit=100[&pack=education]
→ { "data": [ { …signal, "change_seq": 1042 } ], "next": 1042, "hasMore": false }
```
Mỗi signal được tạo, đổi trạng thái, có thêm bằng chứng hoặc đổi nội dung sẽ xuất hiện lại với `change_seq` mới. Lưu `next` sau khi xử lý xong trang; gọi tiếp khi `hasMore` là `true`. Lần đầu dùng `after=0`.

## 4. Xác nhận / bác bỏ từ hệ thống của tenant

`PATCH /v1/signals/:id { "status": "verified" | "rejected", "note": "…" }` hoặc `POST /v1/signals/bulk`. Thay đổi này cũng phát `signal.status_changed`, nên mọi hệ thống khác của tenant đều thấy.
