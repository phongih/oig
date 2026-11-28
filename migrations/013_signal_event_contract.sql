-- Webhook payloads carry the same signal shape as the consumer API (/v2, signalDto).
CREATE OR REPLACE FUNCTION oig_signal_event(s signals) RETURNS jsonb LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object(
    'id', s.id, 'packId', s.pack_id, 'type', s.type, 'label', s.label, 'score', s.score,
    'status', s.status, 'statusNote', s.status_note, 'statusChangedAt', s.status_changed_at,
    'firstSeenAt', s.first_seen_at, 'lastSeenAt', s.last_seen_at, 'eventAt', s.event_at,
    'occurrences', s.occurrence_count, 'changeSeq', s.change_seq, 'payload', s.payload)
$$;
