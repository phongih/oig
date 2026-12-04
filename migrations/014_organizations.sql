-- Organization directory (tenant zone): the schools, projects and companies a tenant
-- tracks or wants to find by place and type. Free-form on purpose: kind/subtype/tags are
-- free text and everything else is optional, so a new industry needs no schema change.
--
-- Search is accent-insensitive through *_key / search_fold columns that the application
-- maintains (src/lib/fold.ts, src/core/store/organizations.ts); no unaccent extension.
-- Only organisation-level facts belong here (name, site address, type). No personal data.

CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE TABLE organizations (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,

  name        text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 200),
  aliases     text[] NOT NULL DEFAULT '{}',

  -- Free text, e.g. kind 'school' + subtype 'international'; 'real_estate' + 'township'.
  kind        text NOT NULL DEFAULT 'other' CHECK (length(btrim(kind)) BETWEEN 1 AND 60),
  subtype     text CHECK (subtype IS NULL OR length(btrim(subtype)) BETWEEN 1 AND 60),
  tags        text[] NOT NULL DEFAULT '{}',

  country     text NOT NULL DEFAULT 'VN' CHECK (country ~ '^[A-Z]{2}$'),
  province    text,
  district    text,
  ward        text,
  address     text,
  lat         double precision,
  lng         double precision,
  CONSTRAINT organizations_location_pair CHECK ((lat IS NULL) = (lng IS NULL)),
  CONSTRAINT organizations_location_range CHECK (lat IS NULL OR (lat BETWEEN -90 AND 90 AND lng BETWEEN -180 AND 180)),

  website     text,
  domain      text,
  -- Joins an organization to the signals about it: signals.payload->>'entity' (or 'school').
  entity_key  text CHECK (entity_key IS NULL OR length(entity_key) BETWEEN 1 AND 60),
  attrs       jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(attrs) = 'object'),

  source      text NOT NULL DEFAULT 'manual' CHECK (source ~ '^[a-z0-9_.-]{1,40}$'),
  source_ref  text NOT NULL CHECK (length(source_ref) BETWEEN 1 AND 200),
  confidence  real CHECK (confidence IS NULL OR confidence BETWEEN 0 AND 1),

  -- Search keys (folded: lowercase, no diacritics). Maintained by the application.
  kind_key      text NOT NULL,
  subtype_key   text,
  province_key  text,
  district_key  text,
  tags_key      text[] NOT NULL DEFAULT '{}',
  search_fold   text NOT NULL DEFAULT '',

  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, source, source_ref)
);

CREATE INDEX organizations_kind_idx   ON organizations (tenant_id, kind_key, subtype_key);
CREATE INDEX organizations_area_idx   ON organizations (tenant_id, province_key, district_key);
CREATE INDEX organizations_geo_idx    ON organizations (tenant_id, lat, lng) WHERE lat IS NOT NULL;
CREATE INDEX organizations_entity_idx ON organizations (tenant_id, entity_key) WHERE entity_key IS NOT NULL;
CREATE INDEX organizations_tags_idx   ON organizations USING gin (tags_key);
CREATE INDEX organizations_search_idx ON organizations USING gin (search_fold gin_trgm_ops);

ALTER TABLE organizations ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON organizations
  USING (tenant_id = oig_current_tenant()) WITH CHECK (tenant_id = oig_current_tenant());

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'oig_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON organizations TO oig_app;
  END IF;
END $$;
