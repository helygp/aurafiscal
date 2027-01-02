-- Chave da conta titular em cada provedor e ambiente, cifrada. Trocada pelo painel, sem recriar o serviço.
CREATE TABLE IF NOT EXISTS provider_accounts (
  provider    text NOT NULL,
  environment text NOT NULL CHECK (environment IN ('sandbox','production')),
  secrets_enc text NOT NULL,
  hint        text NOT NULL,                 -- últimos 4 caracteres, para reconhecer
  updated_by  text NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (provider, environment)
);
