-- AuraCertify — guarda de certificados digitais. Schema próprio "auracertify" (o runner src/migrate.js cria e define o search_path).
-- O arquivo e a senha ficam cifrados com uma chave por certificado; essa chave fica cifrada com a chave do serviço, que só existe no ambiente dele.
CREATE TABLE IF NOT EXISTS certificates (
  id           text PRIMARY KEY,
  tenant_slug  text NOT NULL,
  cnpj         text NOT NULL,                       -- empresa que usa o certificado
  kind         text NOT NULL DEFAULT 'a1',          -- a1 hoje; outros tipos depois (o A1 em arquivo deixa de ser emitido em 2029)
  holder_doc   text NOT NULL,
  holder_name  text NOT NULL,
  issuer       text NOT NULL,
  icp_brasil   boolean NOT NULL DEFAULT false,
  serial       text NOT NULL,
  fingerprint  text NOT NULL,                       -- SHA-256 do certificado público
  not_before   timestamptz NOT NULL,
  not_after    timestamptz NOT NULL,
  status       text NOT NULL DEFAULT 'active' CHECK (status IN ('active','replaced','removed')),
  material     text,                                -- v1.<iv>.<tag>.<dados>; NULL depois de trocado ou removido
  wrapped_key  text,
  key_id       text,
  created_by   text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  ended_at     timestamptz,
  CHECK (status <> 'active' OR (material IS NOT NULL AND wrapped_key IS NOT NULL)),
  CHECK (status = 'active' OR (material IS NULL AND wrapped_key IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS certificates_one_active ON certificates (tenant_slug, cnpj) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS certificates_expiry_idx ON certificates (not_after) WHERE status = 'active';

-- Todo uso fica registrado: quem, quando, para quê e para onde.
CREATE TABLE IF NOT EXISTS usage_log (
  id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_slug    text NOT NULL,
  certificate_id text NOT NULL REFERENCES certificates(id),
  action         text NOT NULL CHECK (action IN ('stored','replaced','released','delivered','delivery_failed','removed')),
  purpose        text,
  destination    text,
  actor          text,
  detail         text,
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS usage_log_cert_idx ON usage_log (tenant_slug, certificate_id, id DESC);

-- Aviso de vencimento já entregue (um por certificado e prazo).
CREATE TABLE IF NOT EXISTS alerts (
  certificate_id text NOT NULL REFERENCES certificates(id),
  tenant_slug    text NOT NULL,
  threshold      int  NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (certificate_id, threshold)
);
