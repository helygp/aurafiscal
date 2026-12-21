-- AuraFiscal F1 — schema próprio "aurafiscal". Só aditivo (CREATE ... IF NOT EXISTS / ADD COLUMN IF NOT EXISTS).
-- Multi-tenant por COLUNA: toda tabela de negócio tem tenant_slug e toda query do serviço filtra por ele.
-- O runner (src/migrate.js) cria o schema, define search_path=aurafiscal e registra cada arquivo em schema_migrations.

-- Empresas emitentes (uma por CNPJ/ambiente/tenant). Segredos do provedor cifrados (AES-256-GCM, AAD = tenant:provider:ambiente:id).
CREATE TABLE IF NOT EXISTS companies (
  id                 text PRIMARY KEY,
  tenant_slug        text NOT NULL,
  provider           text NOT NULL,                                   -- spedy | mock | secondary
  environment        text NOT NULL CHECK (environment IN ('sandbox','production')),
  cnpj               text NOT NULL CHECK (cnpj ~ '^[0-9]{14}$'),
  legal_name         text NOT NULL,
  trade_name         text,
  tax_regime         text NOT NULL DEFAULT 'simples' CHECK (tax_regime IN ('simples','mei')),
  state_registration text,
  email              text,
  address            jsonb,
  config             jsonb NOT NULL DEFAULT '{}'::jsonb,              -- pisCst, cofinsCst, defaultPaymentMethod…
  secrets_enc        text,                                            -- v2.<iv>.<tag>.<dados>
  provider_ref       text,                                            -- id da empresa no provedor
  production_enabled boolean NOT NULL DEFAULT false,                  -- trava: emissão real só com liberação explícita
  active             boolean NOT NULL DEFAULT true,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);
-- um CNPJ por tenant/ambiente/provedor; e, globalmente, um CNPJ por provedor/ambiente (o webhook identifica a empresa pelo CNPJ)
CREATE UNIQUE INDEX IF NOT EXISTS companies_tenant_cnpj_uq ON companies (tenant_slug, provider, environment, cnpj) WHERE active;
CREATE UNIQUE INDEX IF NOT EXISTS companies_provider_cnpj_uq ON companies (provider, environment, cnpj) WHERE active;
CREATE INDEX IF NOT EXISTS companies_tenant_idx ON companies (tenant_slug, created_at DESC);

-- Notas fiscais
CREATE TABLE IF NOT EXISTS invoices (
  id                  text PRIMARY KEY,                                -- uuid (36) — também é o integrationId no provedor
  tenant_slug         text NOT NULL,
  company_id          text NOT NULL REFERENCES companies(id),
  idempotency_key     text NOT NULL,
  request_hash        text NOT NULL,                                   -- sha256 do pedido: mesma chave + corpo diferente = conflito
  order_ref           text,                                            -- referência do chamador (ex.: id do pedido no ERP)
  provider            text NOT NULL,
  environment         text NOT NULL,
  status              text NOT NULL DEFAULT 'processing' CHECK (status IN ('processing','authorized','rejected','cancelled','error')),
  denied              boolean NOT NULL DEFAULT false,                  -- rejected + denied = denegada
  external_id         text,
  number              text,
  series              text,
  access_key          text,
  protocol            text,                                            -- authorization.protocol
  total               numeric(12,2) NOT NULL DEFAULT 0,
  payload             jsonb,
  provider_status     text,
  error_message       text,
  uncertain           boolean NOT NULL DEFAULT false,
  last_check_at       timestamptz,
  check_attempts      int NOT NULL DEFAULT 0,
  cancel_status       text CHECK (cancel_status IN ('requested')),
  cancel_reason       text,
  cancel_requested_at timestamptz,
  cancel_requested_by text,
  issued_at           timestamptz,
  cancelled_at        timestamptz,
  created_by          text,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS invoices_idem_uq ON invoices (tenant_slug, idempotency_key);
-- no máximo uma nota viva (em processamento ou autorizada) por pedido/empresa
CREATE UNIQUE INDEX IF NOT EXISTS invoices_one_live ON invoices (tenant_slug, company_id, order_ref) WHERE order_ref IS NOT NULL AND status IN ('processing','authorized');
CREATE INDEX IF NOT EXISTS invoices_tenant_created_idx ON invoices (tenant_slug, created_at DESC);
CREATE INDEX IF NOT EXISTS invoices_tenant_order_idx ON invoices (tenant_slug, order_ref);
CREATE INDEX IF NOT EXISTS invoices_external_idx ON invoices (company_id, external_id) WHERE external_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS invoices_reconcile_idx ON invoices (last_check_at NULLS FIRST) WHERE status = 'processing' OR cancel_status IS NOT NULL;

-- Eventos da nota (cancelamento e Carta de Correção)
CREATE TABLE IF NOT EXISTS invoice_events (
  id                text PRIMARY KEY,
  tenant_slug       text NOT NULL,
  invoice_id        text NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
  kind              text NOT NULL CHECK (kind IN ('cancellation','correction')),
  seq               int  NOT NULL DEFAULT 1 CHECK (seq BETWEEN 1 AND 20),
  text              text,
  status            text NOT NULL DEFAULT 'sending' CHECK (status IN ('sending','sent','confirmed','failed','unknown')),
  provider_event_id text,
  error_message     text,
  requested_by      text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  confirmed_at      timestamptz
);
CREATE INDEX IF NOT EXISTS invoice_events_invoice_idx ON invoice_events (tenant_slug, invoice_id, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS invoice_events_one_sending ON invoice_events (invoice_id, kind) WHERE status = 'sending';
CREATE UNIQUE INDEX IF NOT EXISTS invoice_events_seq_uq ON invoice_events (invoice_id, kind, seq) WHERE status <> 'failed';

-- Entregas de webhook (dedupe por webhook-id)
CREATE TABLE IF NOT EXISTS webhook_deliveries (
  id           text PRIMARY KEY,
  provider     text NOT NULL,
  webhook_id   text NOT NULL,
  tenant_slug  text,
  company_id   text,
  event        text,
  status       text NOT NULL DEFAULT 'received' CHECK (status IN ('received','processed','failed','ignored')),
  error        text,
  received_at  timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS webhook_deliveries_uq ON webhook_deliveries (provider, webhook_id);
CREATE INDEX IF NOT EXISTS webhook_deliveries_received_idx ON webhook_deliveries (received_at DESC);

-- Metering por tenant/empresa/dia/operação
CREATE TABLE IF NOT EXISTS api_usage (
  tenant_slug text NOT NULL,
  company_id  text NOT NULL DEFAULT '',
  day         date NOT NULL,
  operation   text NOT NULL,
  calls       int  NOT NULL DEFAULT 0,
  errors      int  NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_slug, company_id, day, operation)
);
