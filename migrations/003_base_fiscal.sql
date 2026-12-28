-- F6: base fiscal pública versionada por vigência + perfis fiscais por ramo/setor.
-- Sem tenant_slug de propósito: é referência única para todos os produtos Aura, sem dado de cliente.

-- Cada tentativa de carga de uma fonte (inclusive as que falharam ou não trouxeram mudança)
CREATE TABLE IF NOT EXISTS base_loads (
  id             text PRIMARY KEY,
  source         text NOT NULL CHECK (source IN ('ncm','tipi','cest','cnae')),
  status         text NOT NULL CHECK (status IN ('ok','unchanged','failed')),
  effective_date date NOT NULL,
  origin         text,
  sha256         text,
  rows_total     int  NOT NULL DEFAULT 0,
  added          int  NOT NULL DEFAULT 0,
  changed        int  NOT NULL DEFAULT 0,
  removed        int  NOT NULL DEFAULT 0,
  error          text,
  loaded_by      text,
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS base_loads_source_idx ON base_loads (source, created_at DESC);

-- Uma linha por código e período. valid_to NULL = versão mais recente.
CREATE TABLE IF NOT EXISTS base_entries (
  id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  source         text NOT NULL,
  code           text NOT NULL,                       -- só dígitos; exceção da TIPI: 64039990#01
  valid_from     date NOT NULL,
  valid_to       date,
  description    text NOT NULL,
  data           jsonb NOT NULL DEFAULT '{}'::jsonb,
  search         text NOT NULL DEFAULT '',            -- minúsculo e sem acento, inclui a descrição dos níveis acima
  load_id        text NOT NULL REFERENCES base_loads(id),
  closed_load_id text REFERENCES base_loads(id),
  CHECK (valid_to IS NULL OR valid_to >= valid_from)
);
CREATE UNIQUE INDEX IF NOT EXISTS base_entries_version_uq ON base_entries (source, code, valid_from);
CREATE UNIQUE INDEX IF NOT EXISTS base_entries_open_uq ON base_entries (source, code) WHERE valid_to IS NULL;
CREATE INDEX IF NOT EXISTS base_entries_prefix_idx ON base_entries (source, code text_pattern_ops);
CREATE INDEX IF NOT EXISTS base_entries_load_idx ON base_entries (load_id);
CREATE INDEX IF NOT EXISTS base_entries_closed_idx ON base_entries (closed_load_id) WHERE closed_load_id IS NOT NULL;

-- Perfis fiscais: cada linha é uma VERSÃO. profile_key agrupa as versões do mesmo perfil.
CREATE TABLE IF NOT EXISTS fiscal_profiles (
  id          text PRIMARY KEY,
  profile_key text NOT NULL,
  version     int  NOT NULL,
  status      text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','approved','archived')),
  name        text NOT NULL,
  segment     text NOT NULL,
  cnaes       text[] NOT NULL,                        -- prefixos de 2 a 7 dígitos
  uf          text,                                   -- NULL = todas
  regime      text NOT NULL CHECK (regime IN ('simples','mei','presumido','real')),
  rules       jsonb NOT NULL,
  notes       text,
  valid_from  date NOT NULL,
  valid_to    date,
  created_by  text,
  updated_by  text,
  approved_by text,
  approved_at timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (profile_key, version)
);
CREATE UNIQUE INDEX IF NOT EXISTS fiscal_profiles_one_draft ON fiscal_profiles (profile_key) WHERE status = 'draft';
CREATE INDEX IF NOT EXISTS fiscal_profiles_match_idx ON fiscal_profiles (regime, uf) WHERE status = 'approved';
