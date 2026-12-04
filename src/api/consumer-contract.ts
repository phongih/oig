import { z } from 'zod';

/**
 * Public contract of the consumer API (/v2) and of webhook payloads.
 * Consumers (EduOS, OGC) depend on these shapes only; database columns are
 * mapped here and never returned as-is. Changing a field is a breaking change.
 */

export const SIGNAL_STATUSES = ['unverified', 'verified', 'rejected', 'expired'] as const;

const iso = z.string().datetime({ offset: true });

export const signalDto = z.object({
  id: z.uuid(),
  packId: z.string(),
  type: z.string(),
  label: z.string(),
  score: z.number().nullable(),
  status: z.enum(SIGNAL_STATUSES),
  statusNote: z.string().nullable(),
  statusChangedAt: iso.nullable(),
  firstSeenAt: iso,
  lastSeenAt: iso,
  /** When the underlying event happened (publication time), when known. */
  eventAt: iso.nullable(),
  occurrences: z.number().int(),
  /** Position in the change feed (/v2/signals/changes). */
  changeSeq: z.number().int(),
  /** Pack-specific analysis (entity, topics, summary, sentiment, …); documented per pack. */
  payload: z.record(z.string(), z.unknown()),
}).strict();
export type SignalDto = z.infer<typeof signalDto>;

export const provenanceDto = z.object({
  seenAt: iso,
  /** Snippet around the match (contact details redacted). */
  context: z.string().nullable(),
  document: z.object({ id: z.uuid(), title: z.string().nullable(), url: z.string().nullable(), publishedAt: iso.nullable(), language: z.string().nullable() }).strict(),
  source: z.object({ id: z.uuid(), name: z.string(), url: z.string() }).strict(),
  evidence: z.object({
    id: z.uuid(), fetchedAt: iso, url: z.string(), httpStatus: z.number().int(),
    /** sha256 of the raw response as fetched; proves what OIG saw. */
    contentHash: z.string().nullable(),
    policy: z.object({ decision: z.string().nullable(), rule: z.string().nullable(), reason: z.string().nullable() }).strict(),
  }).strict(),
}).strict();
export type ProvenanceDto = z.infer<typeof provenanceDto>;

export const signalListDto = z.object({ data: z.array(signalDto), nextCursor: z.string().nullable() }).strict();
export const signalDetailDto = z.object({ signal: signalDto, provenance: z.array(provenanceDto) }).strict();
export const changesDto = z.object({ data: z.array(signalDto), next: z.number().int(), hasMore: z.boolean() }).strict();
export const errorDto = z.object({ error: z.object({ code: z.string(), message: z.string() }).strict() }).strict();

const ts = (v: unknown): string | null => (v == null ? null : new Date(v as string).toISOString());

/** Row with the columns selected by SIGNAL_COLUMNS. */
export function toSignalDto(r: Record<string, any>): SignalDto {
  return {
    id: r.id, packId: r.pack_id, type: r.type, label: r.label,
    score: r.score == null ? null : Number(r.score),
    status: r.status, statusNote: r.status_note ?? null, statusChangedAt: ts(r.status_changed_at),
    firstSeenAt: ts(r.first_seen_at)!, lastSeenAt: ts(r.last_seen_at)!, eventAt: ts(r.event_at),
    occurrences: Number(r.occurrence_count), changeSeq: Number(r.change_seq), payload: r.payload ?? {},
  };
}

export const SIGNAL_COLUMNS = `id, pack_id, type, label, score, status, status_note, status_changed_at,
  first_seen_at, last_seen_at, event_at, occurrence_count, change_seq, payload`;

export function toProvenanceDto(r: Record<string, any>): ProvenanceDto {
  const p = (r.policy_decision ?? {}) as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === 'string' ? v : null);
  return {
    seenAt: ts(r.seen_at)!, context: r.context ?? null,
    document: { id: r.document_id, title: r.title ?? null, url: r.canonical_url ?? null, publishedAt: ts(r.published_at), language: r.language ?? null },
    source: { id: r.source_id, name: r.source_name, url: r.source_url },
    evidence: {
      id: r.evidence_id, fetchedAt: ts(r.fetched_at)!, url: r.final_url, httpStatus: Number(r.http_status), contentHash: r.content_hash ?? null,
      policy: { decision: str(p.decision), rule: str(p.rule), reason: str(p.reason) },
    },
  };
}

export function apiError(code: string, message: string) {
  return { error: { code, message } };
}

export const organizationDto = z.object({
  id: z.uuid(),
  name: z.string(),
  aliases: z.array(z.string()),
  kind: z.string(),
  subtype: z.string().nullable(),
  tags: z.array(z.string()),
  country: z.string(),
  province: z.string().nullable(),
  district: z.string().nullable(),
  ward: z.string().nullable(),
  address: z.string().nullable(),
  location: z.object({ lat: z.number(), lng: z.number() }).strict().nullable(),
  /** Distance from `near` in km (only when searching by position). */
  distanceKm: z.number().nullable(),
  website: z.string().nullable(),
  domain: z.string().nullable(),
  /** Joins to signals: GET /v2/signals?entity=<entityKey>. */
  entityKey: z.string().nullable(),
  attrs: z.record(z.string(), z.unknown()),
  source: z.string(),
  sourceRef: z.string(),
  confidence: z.number().nullable(),
  createdAt: iso,
  updatedAt: iso,
}).strict();
export type OrganizationDto = z.infer<typeof organizationDto>;

export function toOrganizationDto(r: Record<string, any>): OrganizationDto {
  return {
    id: r.id, name: r.name, aliases: r.aliases ?? [], kind: r.kind, subtype: r.subtype ?? null, tags: r.tags ?? [],
    country: r.country, province: r.province ?? null, district: r.district ?? null, ward: r.ward ?? null, address: r.address ?? null,
    location: r.lat == null ? null : { lat: Number(r.lat), lng: Number(r.lng) },
    distanceKm: r.distance_km == null ? null : Math.round(Number(r.distance_km) * 100) / 100,
    website: r.website ?? null, domain: r.domain ?? null, entityKey: r.entity_key ?? null, attrs: r.attrs ?? {},
    source: r.source, sourceRef: r.source_ref, confidence: r.confidence == null ? null : Number(r.confidence),
    createdAt: ts(r.created_at)!, updatedAt: ts(r.updated_at)!,
  };
}
