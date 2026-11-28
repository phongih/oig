#!/bin/bash
# Runs once on first boot of the postgres volume. Creates the two OIG roles.
# oig_owner owns the schema (migrations). oig_app is what api/worker use: no BYPASSRLS.
set -euo pipefail
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<SQL
CREATE ROLE oig_owner LOGIN PASSWORD '${OIG_OWNER_PASSWORD}';
CREATE ROLE oig_app   LOGIN PASSWORD '${OIG_APP_PASSWORD}' NOSUPERUSER NOBYPASSRLS;
CREATE DATABASE oig OWNER oig_owner;
SQL
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname oig -c "CREATE EXTENSION IF NOT EXISTS pgcrypto;"
