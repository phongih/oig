import { z } from 'zod';
import { changesDto, errorDto, provenanceDto, signalDetailDto, signalDto, signalListDto } from './consumer-contract.js';

/** OpenAPI 3.1 for the consumer API; schemas are generated from the same zod contract the code uses. */
export function openApiDocument() {
  const schema = (s: z.ZodType) => {
    const j = z.toJSONSchema(s, { target: 'draft-2020-12', io: 'output' }) as Record<string, unknown>;
    delete j.$schema;
    return j;
  };
  const ref = (n: string) => ({ $ref: `#/components/schemas/${n}` });
  const json = (s: object) => ({ content: { 'application/json': { schema: s } } });
  const errors = {
    400: { description: 'Tham số không hợp lệ', ...json(ref('Error')) },
    401: { description: 'Thiếu hoặc sai API key', ...json(ref('Error')) },
    403: { description: 'Key thiếu quyền', ...json(ref('Error')) },
    429: { description: 'Vượt giới hạn request; xem Retry-After', ...json(ref('Error')) },
  };
  const q = (name: string, description: string, s: object = { type: 'string' }) => ({ name, in: 'query', required: false, description, schema: s });

  return {
    openapi: '3.1.0',
    info: {
      title: 'OIG Consumer API',
      version: '2.0.0',
      description: 'API cho hệ thống của tenant (EduOS, OGC). Mỗi key chỉ thấy dữ liệu của tenant mình. Giới hạn request theo key: header RateLimit-Limit / RateLimit-Remaining / RateLimit-Reset; 429 kèm Retry-After.',
    },
    servers: [{ url: 'https://oig.eduos.vn/v2' }],
    security: [{ apiKey: [] }],
    components: {
      securitySchemes: { apiKey: { type: 'http', scheme: 'bearer', description: 'API key của tenant: oig_<prefix>_<secret>' } },
      schemas: {
        Signal: schema(signalDto), Provenance: schema(provenanceDto), SignalList: schema(signalListDto),
        SignalDetail: schema(signalDetailDto), Changes: schema(changesDto), Error: schema(errorDto),
      },
    },
    paths: {
      '/me': { get: { summary: 'Tenant, quyền của key, giới hạn request', responses: { 200: { description: 'OK' }, 401: errors[401] } } },
      '/packs': { get: { summary: 'Các Pack tenant đang dùng', responses: { 200: { description: 'OK' }, 401: errors[401] } } },
      '/signals': {
        get: {
          summary: 'Danh sách signal, mới nhất trước',
          parameters: [
            q('pack', 'Pack id, ví dụ education'), q('type', 'Loại signal'),
            q('status', 'Một hoặc nhiều trạng thái, phân cách bằng dấu phẩy: unverified, verified, rejected, expired'),
            q('from', 'Thời điểm sự kiện từ (ISO 8601, bao gồm)', { type: 'string', format: 'date-time' }),
            q('to', 'Thời điểm sự kiện tới (ISO 8601, không bao gồm)', { type: 'string', format: 'date-time' }),
            q('entity', 'Đối tượng theo dõi (id trong payload.entity)'), q('topic', 'Chủ đề (id trong payload.topics)'),
            q('limit', '1–200, mặc định 50', { type: 'integer', minimum: 1, maximum: 200 }),
            q('cursor', 'nextCursor của trang trước'),
          ],
          responses: { 200: { description: 'OK', ...json(ref('SignalList')) }, ...errors },
        },
      },
      '/signals/changes': {
        get: {
          summary: 'Nguồn thay đổi: signal tạo mới hoặc thay đổi sau con trỏ, cũ trước',
          parameters: [q('after', 'changeSeq đã xử lý (0 lần đầu)', { type: 'integer', minimum: 0 }), q('limit', '1–500', { type: 'integer' }), q('pack', 'Pack id')],
          responses: { 200: { description: 'OK', ...json(ref('Changes')) }, ...errors },
        },
      },
      '/signals/{id}': {
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
        get: {
          summary: 'Signal và toàn bộ chuỗi bằng chứng (bài gốc, nguồn, lần thu thập, quyết định policy)',
          responses: { 200: { description: 'OK', ...json(ref('SignalDetail')) }, 404: { description: 'Không có (kể cả khi id thuộc tenant khác)', ...json(ref('Error')) }, ...errors },
        },
        patch: {
          summary: 'Xác nhận / bác bỏ (cần quyền signals:write)',
          requestBody: json({ type: 'object', required: ['status'], additionalProperties: false, properties: {
            status: { enum: ['unverified', 'verified', 'rejected'] }, note: { type: 'string', maxLength: 1000 } } }),
          responses: { 200: { description: 'OK' }, 404: { description: 'Không có', ...json(ref('Error')) }, ...errors },
        },
      },
    },
  };
}
