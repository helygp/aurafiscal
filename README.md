# AuraFiscal

Camada fiscal do ecossistema Aura: um serviço próprio (container próprio no futuro) que fica **entre os produtos Aura e os
provedores de nota fiscal**. O ERP deixa de falar com cada provedor e passa a falar com o AuraFiscal, com um único contrato.

> **Status: F1 (serviço) + F2 (strangler no ERP) prontos no código.** **Nada foi implantado**: sem container, sem rota no Traefik,
> sem chamada ao Spedy real. O ERP ganhou o adapter `aurafiscal` e a flag `fiscal_backend` (padrão `direct` = comportamento de sempre) — ver
> a seção [F2](#f2--strangler-no-erp-373). Ligar em staging2 exige subir o container (confirmação do Hely) e seguir o passo a passo da seção.

## Decisões do dono

| Decisão | Consequência no código |
|---|---|
| AuraFiscal é serviço próprio | `services/aurafiscal/`, schema Postgres próprio `aurafiscal`, sem import do ERP |
| A AuraWorx contrata o provedor | Chave **titular** do Spedy fica com a AuraWorx (`SPEDY_TITULAR_API_KEY`); cada empresa tem a sua chave, guardada cifrada |
| Primeiro gateway = Spedy | `src/gateways/spedy.js` (corrigido). `mock` para dev/testes; `secondary` é stub documentado |
| Regime Simples | Validação aceita só `simples`/`mei`; CSOSN 101–900, CST PIS/COFINS configurável (padrão 49) |
| Regras fiscais (F6, 23/12/2026) | Base pública, motor de regras, regras da empresa e crítica fiscal ficam **no AuraFiscal**, não no ERP: uma fonte de verdade para todos os produtos Aura |
| ERP vira casca (F2) | Mesmo contrato `emit/refresh/find/cancel/document/correct`; adapter `aurafiscal` + flag `fiscal_backend=direct\|aurafiscal` por tenant **(feito em #373, nada ligado)** |

## Arquitetura

```
 API do tenant (ERP)                         AuraFiscal (este serviço)                    Provedor
┌──────────────────┐  JWT HS256 {tenantSlug,  ┌─────────────────────────────────────┐    ┌────────────┐
│ adapter          │  scope:'fiscal'}         │ Express  /v1/*                      │    │  Spedy     │
│ 'aurafiscal' F2  │ ───────────────────────► │  auth ► service ► gateway ► limiter ├───►│ (sandbox / │
└──────────────────┘   Idempotency-Key        │          │                          │    │  produção) │
                                              │          ▼                          │    └─────┬──────┘
                                              │   repo (pg | memória)  vault AES-GCM│          │ webhook assinado
                                              │   schema "aurafiscal"               │◄─────────┘ (Standard Webhooks)
                                              └─────────────────────────────────────┘  POST /v1/webhooks/spedy
```

```
src/
  server.js        monta tudo, migrations no start, reconciliador (60 s), SIGTERM limpo
  app.js           rotas Express + tratamento de erro (contrato HTTP)
  service.js       regras: emissão idempotente, refresh/find, cancelamento, CC-e, documentos, webhooks, reconciliação
  state.js         máquina de estados (lib-state do ERP) + buildPatch (grava com otimismo)
  validate.js      contrato canônico do payload (mesmo do lib-payload do ERP) + validação fiscal (zod + centavos inteiros)
  auth.js          JWT de serviço por tenant (padrão do token do assistente #349)
  vault.js         AES-256-GCM com AAD (padrão do vault de connectors do ERP)
  limiter.js       fila + janelas 5/s e 60/min por empresa, retry com backoff, relógio injetável
  safe-fetch.js    download de PDF/XML endurecido contra SSRF (inclui DNS rebinding)
  webhooks.js      verificação Standard Webhooks (HMAC-SHA256, timestamp, rotação)
  log.js           logger JSON com máscara de segredos
  migrate.js       runner de migrations aditivas (checksum, advisory lock)
  base/            base fiscal pública com vigência (sources · versioning · service), perfis por ramo (profiles) e motor de regras (engine)
  admin/           tela de gestão: login, API da tela e página estática (public/)
  gateways/        index (interface comum) · spedy · mock · secondary (stub)
  repo/            index (contrato) · pg · memory
migrations/001_init.sql          companies, invoices, invoice_events, webhook_deliveries, api_usage
migrations/002_regime_normal.sql companies passa a aceitar Lucro Presumido e Real
migrations/003_base_fiscal.sql   base_loads, base_entries, fiscal_profiles
test/*.test.mjs           node:test, Spedy SIMULADO local, relógio falso (nenhuma chamada à rede real)
```

### Princípios herdados do ERP (e mantidos)

- **Desfecho desconhecido nunca vira `error`** (timeout, rede, 408/5xx, 2xx sem id): a nota fica `processing` + `uncertain`. Quem resolve é a
  reconciliação (`refresh` → `find` por `integrationId`). `error` definitivo só se o provedor **confirma** que não conhece a nota por ≥ 10 min.
- **Máquina de estados**: `processing → authorized|rejected|error|cancelled`, `authorized → cancelled`; resposta atrasada nunca regride a nota
  (gravação condicionada ao status lido). **Denegada** = `rejected` + `denied:true` (terminal, não aceita CC-e).
- **Cancelamento assíncrono**: trava `cancel_status='requested'` + evento criado **antes** da chamada; nota só vira `cancelled` quando o provedor confirma.
- **CC-e**: número sequencial sem buracos, um envio por vez, desfecho desconhecido não reenvia sozinho.
- **Uma nota viva por pedido/empresa** (índice único) + **idempotência por tenant** (`Idempotency-Key`).

### Multi-tenant

Isolamento por **coluna `tenant_slug`**. O tenant vem **somente** do JWT verificado (nunca de header, body ou query) e é passado a **todo**
método do repositório; os métodos `sys*` (webhook, reconciliador) são os únicos sem tenant e devolvem a linha com o seu tenant.
Os testes (`tenant-isolation.test.mjs`) provam leitura, listagem, ações e webhooks cruzados entre tenants.

### Autenticação service-to-service

`Authorization: Bearer <JWT>` — HS256, `{ tenantSlug, scope:'fiscal' }`, `iss=aura-api`, `aud=aurafiscal`, `exp` obrigatório (máx. 10 min; use 5).

- `AURAFISCAL_SERVICE_SECRET` é o **segredo-mestre**, só do AuraFiscal. Cada tenant recebe uma **chave derivada**
  `K_t = HMAC-SHA256(mestre, "aurafiscal-tenant:" + slug)`, gerada com `AURAFISCAL_SERVICE_SECRET=<mestre> node src/auth.js <slug>` (hex).
  O container da API do tenant guarda só `K_t` (variável `AURAFISCAL_TENANT_KEY` ou campo secreto da conexão no ERP — ver F2) → um tenant comprometido **não** forja token de outro.
- Assinar: no ERP, `services/api/src/lib/connectors/aurafiscal-client.js` (`signServiceToken`, só `node:crypto`, mesmos claims); em scripts, `signServiceToken({ tenantSlug, secret: Buffer.from(hexKt, 'hex') })` de `src/auth.js` (usa `jose`).
- `AURAFISCAL_ALLOW_SHARED_SIGNING=true` aceita também token assinado direto com o mestre (dev/transição; não use em produção).

## Variáveis de ambiente

| Variável | Obrigatória | Padrão | Descrição |
|---|---|---|---|
| `AURAFISCAL_SERVICE_SECRET` | sim | — | Segredo-mestre dos tokens de serviço |
| `AURAFISCAL_VAULT_KEY` | produção | — | Chave do cofre AES-256-GCM (qualquer texto longo; trocar invalida o que foi salvo) |
| `DATABASE_URL` **ou** `PGHOST/PGPORT/PGUSER/PGPASSWORD/PGDATABASE` | produção | host `supabase-db`, porta 5432, db/usuário `postgres` | Postgres. **Nunca IP fixo** (muda após restart) |
| `AURAFISCAL_REPO` | não | `pg` se houver config de banco, senão `memory` | `memory` é proibido em produção |
| `AURAFISCAL_AUTO_MIGRATE` | não | `true` | Roda `migrations/` no start |
| `PORT` | não | `3010` | |
| `SPEDY_BASE_URL_SANDBOX` / `SPEDY_BASE_URL_PRODUCTION` | não | `https://sandbox-api.spedy.com.br/v1` / `https://api.spedy.com.br/v1` | Confirmados em `docs.spedy.com.br/reference/introducao` |
| `SPEDY_TITULAR_API_KEY` | não | — | Chave titular da AuraWorx — só para criar empresas via API (opcional; ver pendências) |
| `SPEDY_WEBHOOK_SECRETS` | para receber webhook | — | `whsec_…` da conta (vírgula separa vários, p/ rotação). Obtido em `GET /v1/webhooks/secret` |
| `AURAFISCAL_ENABLE_MOCK` | não | `true` fora de produção | Liga o gateway `mock` |
| `AURAFISCAL_RATE_PER_MIN` / `_PER_SEC` / `_MAX_QUEUE` / `_MAX_WAIT_MS` | não | 60 / 5 / 200 / 20000 | Limitador por empresa |
| `AURAFISCAL_RECONCILE_MS` | não | `60000` | Período do reconciliador |
| `AURAFISCAL_WEBHOOK_TOLERANCE_S` | não | `300` | Tolerância de relógio do webhook |
| `AURAFISCAL_ALLOW_SHARED_SIGNING` | não | `false` | Ver autenticação |
| `AURAFISCAL_ADMIN_USERS` | para a tela | — | Pessoas da tela de gestão (JSON). Vazio = tela desligada. Ver [Base fiscal](#base-fiscal-pública-e-perfis-por-ramo-f6-1ª-entrega) |
| `AURAFISCAL_BASE_REFRESH_HOURS` | não | 24 em produção, 0 fora | De quantas em quantas horas conferir as tabelas públicas (0 = só pela tela) |
| `LOG_LEVEL` | não | `info` | `debug\|info\|warn\|error` |

Em produção o serviço **recusa subir** sem `AURAFISCAL_SERVICE_SECRET`, sem `AURAFISCAL_VAULT_KEY` ou com repositório em memória.

## Contrato da API v1

JSON, `Authorization: Bearer <JWT de serviço>`. Opcional: `X-Aura-Actor: <email>` (auditoria; o ERP envia o e-mail do usuário em emissão, cancelamento e CC-e — #381 S4). Erros: `{ error, code, problems? }`.

| Método e rota | O que faz |
|---|---|
| `GET /health` | Sem auth. `{ ok, service, repo, db }` (503 se o banco cair) |
| `POST /v1/companies` | Cadastra empresa emitente (201). Corpo: `cnpj, legalName, tradeName?, taxRegime('simples'\|'mei'), stateRegistration?, email?, address{street,number,district,city,state,zip,cityIbge}, provider('spedy'\|'mock'), environment('sandbox'\|'production'), providerApiKey?, webhookSecret?, productionEnabled?, config{pisCst?,cofinsCst?,defaultPaymentMethod?}`. A chave é cifrada e **nunca** volta nas respostas |
| `GET /v1/companies` · `GET /v1/companies/:id` | Lista / lê (do tenant) |
| `POST /v1/invoices` | Emite. Cabeçalho **`Idempotency-Key`** (ou `integrationId` no corpo). Corpo `{ companyId, payload, environment? }` — `payload` é o canônico do ERP (abaixo); `environment` (`sandbox`\|`production`, opcional, #381 S5) é o ambiente que o chamador espera: se a empresa estiver em outro, **409 `environment_mismatch`** e nada é gravado. **201** nova · **200** repetição (`Idempotent-Replay: true`) · 409 chave reutilizada com outro pedido / pedido já tem nota viva · 422 `problems[]` · 503 `Retry-After` (limite do provedor; nada foi gravado, reenvie com a mesma chave) |
| `GET /v1/invoices?orderId&status&companyId&limit` | Lista |
| `GET /v1/invoices/:id` | Lê. Campos: `id, companyId, orderId, status, denied, number, series, accessKey, protocol, total, providerStatus, error, uncertain, cancelStatus, stuck, canDownload, canCorrect, issuedAt, cancelledAt…` |
| `POST /v1/invoices/:id/refresh` | Reconsulta o provedor (find/refresh) e aplica pela máquina de estados |
| `POST /v1/invoices/:id/cancel` `{ reason }` | 15–255 caracteres. **200** cancelada · **202** pedido registrado, aguardando o provedor · 409 · 502 recusa · **503 `rate_limited`** (limite do provedor: nada foi enviado, a trava é liberada e o evento fica `failed`; reenvie — #381 C1) |
| `POST /v1/invoices/:id/correct` `{ text }` | CC-e 15–1000 caracteres, até 20 por nota. **201** enviada · **202** sem desfecho (não reenvia sozinho) · **503 `rate_limited`** (nada enviado; o número da carta é liberado) |
| `GET /v1/invoices/:id/document?kind=pdf\|xml` | Bytes do DANFE/XML (nota autorizada ou cancelada) |
| `GET /v1/invoices/:id/events` | Histórico de cancelamento e cartas |
| `GET /v1/usage?from&to` | Metering (chamadas/erros por dia e operação) do tenant |
| `POST /v1/webhooks/:provider` | Público, autenticado por **assinatura**. Corpo bruto; 200 com `{ok}`; 401 assinatura inválida; dedupe por `webhook-id` |

### Payload canônico (igual ao `buildPayload` do ERP)

```jsonc
{ "orderId": "ped-1", "total": 200, "interstate": false, "note": "…",
  "payment": { "method": "pix" },                       // opcional; enum do provedor (padrão "other"); '99' é recusado
  "buyer": { "name": "…", "document": "CPF/CNPJ", "email": "…", "ieIndicator": 1,   // 1 contribuinte · 2 isento · 9 não contribuinte
             "stateRegistration": "…", "address": { "street":"…","number":"…","district":"…","city":"…","state":"SP","zip":"14400000","cityIbge":"3516200" } },
  "items": [ { "code":"SKU1","description":"…","ncm":"61159500","origin":0,"unit":"PAR","qty":10,"unitPrice":12.5,"total":125,
               "cfop":"5102","csosn":"102", "taxes": { "pis": {"cst":"49"}, "cofins": {"cst":"49"} } } ] }   // taxes opcional
```

O serviço **revalida** (NCM 8 dígitos, CFOP×operação, CSOSN, UF/IBGE/CEP, CPF/CNPJ, IE, soma dos itens = total em centavos).

### NFS-e (nota de serviço) — `model: "nfse"`

Mesma rota `POST /v1/invoices`, mesmo ciclo (idempotência, reconciliação, webhook, cancelamento, PDF/XML). O gateway Spedy usa
`/v1/service-invoices` quando `payload.model === "nfse"` (sem `model`, ou `"nfe"`, segue NF-e em `/v1/product-invoices`).
NFS-e **não tem Carta de Correção** (`422 correction_not_supported`; `canCorrect=false`). A resposta traz `model`.

```jsonc
{ "model": "nfse", "orderId": "os-1", "total": 150, "description": "Assinatura mensal do Aura Platform",
  "effectiveDate": "2026-12-21T10:00:00-03:00",            // opcional (competência)
  "buyer": { "name": "…", "document": "CPF/CNPJ", "email": "…", "cityTaxNumber": "…",
             "address": { … } },                              // endereço opcional
  "service": { "federalServiceCode": "1.03",                  // item da LC 116 (aceita 0103)
               "cityServiceCode": "…", "nationalTaxationCode": "010301", "nbsCode": "…", "cnaeCode": "6203100",
               "taxationType": "taxationInMunicipality", "issRate": 2, "issWithheld": false } }   // ISS em % (2 = 2%)
```

Cada campo de `service` cai para `config.nfse` da empresa (`POST /v1/companies` → `config.nfse { … }`) e, na falta, para a
regra de tributação cadastrada no painel da Spedy. Teste contra o **sandbox real**: `scripts/spedy-sandbox.mjs` (ver cabeçalho do script).

## Os 8 bugs do adapter Spedy do ERP — corrigidos aqui

| # | Bug no adapter do ERP | Correção no gateway | Teste |
|---|---|---|---|
| 1 | cancelamento enviava `justification` | `DELETE /product-invoices/{id}` com `{ reason }` (único campo aceito) | `spedy-gateway › bug 1` |
| 2 | pagamento `'99'` genérico | enum do provedor (`pix`, `billetBanking`, …, `other`); `'99'` é recusado | `bug 2 e 3 e 7` |
| 3 | faltavam campos de imposto/tributável | `unitTax/quantityTax/unitTaxAmount` + `taxes.icms{origin,csosn}`, `pis{cst}`, `cofins{cst}` | idem |
| 4 | `denied` e outros status ausentes | `created/enqueued/received/inContingent→processing`, `authorized`, `rejected`, `denied→rejected+denied`, `canceled/removed/disabled→cancelled` | `bug 4` |
| 5 | protocolo lido no nível errado | `authorization.protocol` (e `authorization.date`) | `bug 5` |
| 6 | `find` "chutado" | lista por `integrationId`, **confere** cada item; vazia ⇒ `notFound`; sem match ⇒ `inconclusive` | `bug 6` |
| 7 | CST PIS/COFINS fixo (`7`) | item › `config` da empresa › padrão `49`; validado | `bug 2 e 3 e 7` |
| 8 | webhook sem verificação | Standard Webhooks: HMAC-SHA256, `webhook-id.timestamp.corpo`, tolerância 5 min, vários `v1,`, dedupe por id | `webhook.test.mjs` |

## Segurança

- **Cofre**: segredos de provedor em AES-256-GCM, AAD = `tenant:provider:ambiente:companyId` (segredo copiado para outra linha não decifra).
- **Logs**: `log.js` mascara chaves sensíveis, JWT/Bearer, `whsec_` e qualquer segredo registrado em runtime; mensagens do provedor passam por `sanitizeMessage`.
- **SSRF**: o 1º salto de download vai só à URL base configurada; saltos seguintes exigem https/443, sem credenciais, host público, IP validado **na conexão** (fecha DNS rebinding), ≤ 2 saltos, ≤ 10 MB.
- **Limites**: corpo ≤ 1 MB, janela por IP no webhook e por tenant na API, rate limit do provedor por empresa (5/s e 60/min, fila FIFO, 503 + `Retry-After` se estourar).
- **Produção real travada**: empresa em `production` só emite com `productionEnabled=true`.

## Rodando e testando

```bash
cd services/aurafiscal
npm install            # (no monorepo as dependências já são as mesmas do services/api)
npm test               # node --test test/*.test.mjs  → Spedy simulado local, repo em memória, relógio falso
# opcional: contra um Postgres LOCAL descartável (derruba o schema "aurafiscal"!)
AURAFISCAL_TEST_PG_URL=postgres://postgres@127.0.0.1:5432/postgres node --test test/pg.test.mjs
# subir localmente (memória)
AURAFISCAL_SERVICE_SECRET=dev node src/server.js
# migrations manualmente
DATABASE_URL=postgres://… npm run migrate
```

## NFC-e, Simples em 2027 e certificado (AuraCertify)

- **NFC-e** (`model: 'nfce'`): mesma rota `POST /v1/invoices`, comprador opcional, `payments[]` obrigatório. Antes, configurar série e CSC em `PUT /v1/companies/:id/nfce`. Em contingência a nota volta com `status: processing` e `contingency: true`: já vale, já tem PDF/XML, e só cancela depois da SEFAZ confirmar.
- **Devolução de venda**: NF-e com `purpose: 'devolution'`, `referencedKeys` e CFOP de entrada (1202, 1201, 1411).
- **Simples desde 01/03/2027**: `PUT /v1/companies/:id/simples` com a receita de 12 meses e o mês (ou as duas alíquotas do contador). Regras e fontes em `src/simples.js`.
- **AuraCertify** (`src/certify`): cofre de certificados A1, processo próprio (`node src/certify/server.js`, porta 3020), banco no schema `auracertify`, **sem rota pública**. Variáveis: `AURACERTIFY_KEY` (só nele), `AURACERTIFY_SERVICE_SECRET` (nele e no AuraFiscal), `DATABASE_URL`, `PORT=3020` (a imagem vem com 3010, que é a do AuraFiscal); no AuraFiscal, `AURACERTIFY_URL`. `AURACERTIFY_ALLOW_TEST_CERTS=true` só em teste. Perder `AURACERTIFY_KEY` é perder os certificados guardados.
- Não provado com documento real: envio do certificado e configuração da NFC-e no Spedy exigem conta titular e um A1 válido.

## Publicação na staging2 (automática, sem queda)

Push na branch `staging2` roda os testes e publica com `deploy/staging2.sh`: o novo sobe ao lado do atual, só assume depois de saudável, e o anterior fica parado em `aurafiscal-staging2-previous`. Se falhar, o atual segue. O Hely autorizou em 02/01/2027 publicar na staging2 sem perguntar a cada vez; **produção continua exigindo "pode publicar"**.
Voltar à versão anterior: reverter o commit na branch `staging2`. Com pressa, na VPS: `docker stop aurafiscal-staging2 && docker rename aurafiscal-staging2 aurafiscal-staging2-ruim && docker rename aurafiscal-staging2-previous aurafiscal-staging2 && docker start aurafiscal-staging2`.
Chave da conta titular da Spedy: painel › Provedor (só admin), ou `… | node src/admin/provider-key.js spedy sandbox "quem"`. Não exige recriar o container; a variável `SPEDY_TITULAR_API_KEY` vale só quando não há chave gravada.
Variável de ambiente nova ainda exige recriar o container à mão.

## Deploy (futuro — NÃO feito)

O `Dockerfile` (node:22-bookworm-slim, usuário `node`, healthcheck em Node) **não tem labels Traefik** de propósito.
Quando for subir, valem as regras do `CLAUDE.md`:

1. **Recriar/criar container com rota exige confirmação do Hely**: avisar riscos, listar domínios afetados, aguardar o ok.
2. Rede/labels necessários: `--network prod_default` (para o Traefik) **e** `supabase_supabase_net` (para o banco `supabase-db`);
   `--label traefik.docker.network=prod_default`, `traefik.enable=true`, `traefik.http.routers.aurafiscal.rule=Host(...)`,
   `…entrypoints=websecure`, `…tls.certresolver=…`, `…services.aurafiscal.loadbalancer.server.port=3010`.
   **Não** definir o mesmo hostname em `@docker` e `@file` (409). Sem a label de rede o Traefik pega o IP errado e o site cai em silêncio.
3. Recursos: `--memory 256m --memory-swap 256m --cpus 0.5`. Criar/recriar = `stop → rm → run` (nunca `restart`).
4. O endpoint de webhook precisa ser **público** (HTTPS) para o Spedy; o resto da API pode ficar só na rede interna (a API do tenant chama por nome de container, sem passar pelo Traefik).
5. Definir `AURAFISCAL_SERVICE_SECRET`, `AURAFISCAL_VAULT_KEY`, `SPEDY_WEBHOOK_SECRETS`, `PG*`. Fazer backup do banco antes da 1ª migration em produção.
6. O monorepo tem `workspaces: ["services/*"]`: este diretório entra no workspace; o `package-lock.json` da raiz será atualizado no próximo `npm install` (as dependências são as mesmas do `services/api`).

## Pendências que dependem do Hely / do sandbox

1. **Conta Spedy** (AuraWorx como titular) + chave de API do **sandbox** por empresa.
2. **CNPJ da empresa emitente + certificado digital A1** (cadastro da empresa e do certificado no Spedy) e credenciamento estadual de NF-e.
3. **Dados do contador**: confirmar CSOSN, CST de PIS/COFINS (padrão `49` é o do exemplo oficial do Spedy para Simples), CFOPs por operação e a forma de pagamento padrão (hoje `other`; a SEFAZ pede descrição quando é "outros").
4. `AURAFISCAL_SERVICE_SECRET` (gerar aleatório de 32+ bytes), `AURAFISCAL_VAULT_KEY`, `whsec_…` da conta Spedy; webhooks cadastrados (um por evento: `invoice.status_changed`, `invoice.authorized`, `invoice.rejected`, `invoice.canceled`, `invoice.contingency`) apontando para `https://<host>/v1/webhooks/spedy`.
5. **Itens a validar no sandbox** (não confirmados na documentação pública; estão isolados e marcados `VALIDAR NO SANDBOX` no código):
   `receiver.stateTaxNumberIndicator` (nomes do enum), tipos numéricos de `csosn/cst/origin`, resposta da CC-e (`eventId`), filtro `integrationId` na listagem (por isso `find` confere item a item),
   corpo/resposta de `POST /companies` (criação de empresa por API) e se `GET /product-invoices/{id}/pdf|xml` devolve o arquivo ou um link.

## F2 — strangler no ERP (#373)

O ERP passa a poder emitir **pelo AuraFiscal** sem mexer em quem emite direto. Tudo é opt-in por tenant; com a flag no padrão (`direct`) o
comportamento é exatamente o anterior.

### O que foi entregue

| Onde | Arquivo | O que faz |
|---|---|---|
| ERP (núcleo) | `services/api/src/lib/connectors/aurafiscal-client.js` | Cliente HTTP: assina o JWT de serviço (HS256, 5 min), `AURAFISCAL_URL`, timeouts, sem seguir redirecionamento, `afHealth()`. Nada de segredo em log/mensagem |
| ERP (núcleo) | `services/api/src/lib/connectors/sanitize.js` | `sanitizeMessage` (fonte única; `modules/fiscal/adapters.js` reexporta) |
| ERP (módulo fiscal) | `services/api/src/modules/fiscal/adapter-aurafiscal.js` | Adapter `aurafiscal` (`emit/refresh/find/cancel/document/correct` + `preflight/health`), registrado em `ADAPTERS` |
| ERP (módulo fiscal) | `services/api/src/modules/fiscal/lib-backend.js` | Flag `fiscal_backend` por tenant |
| ERP (módulo fiscal) | `routes/index.js` | `GET /backend`, `GET /backend/health` (admin), `PUT /backend` (admin); `/status` e a emissão escolhem a conexão pela flag |
| ERP (conectores) | `lib/connectors/providers.js` | Provider `aurafiscal` (categoria própria `fiscal_gateway`); `connectors/routes` valida campos com `pattern` |
| ERP (web) | `apps/erp/src/modules/fiscal/FiscalPage.jsx` | Indicador do backend; aba **Backend fiscal** (só admin) com requisitos, health e troca |
| Teste | `services/api/scripts/test-fiscal-aurafiscal.mjs` | Sobe o AuraFiscal real em memória (gateway `mock`) + stubs; mais de 130 verificações, sem banco e sem rede externa |

### Flag `fiscal_backend` (por tenant)

- **Onde**: tabela `settings` do banco do tenant, `key='fiscal_backend'`, valor jsonb `"direct"` | `"aurafiscal"`. É o mesmo padrão de `enabled_modules`
  (`core/modules/state.js`): já existe em todo tenant, **não precisa de migration**, não mistura "qual backend" com "credenciais" (Conectores).
  Ausente ou com lixo ⇒ `direct`; tabela inexistente (42P01) também. **Erro transitório de leitura NÃO vira `direct`** (#381 R2): emitir responde 503 e `/status` degrada com `backendUnknown`.
  Formato gravado: `{"value":"aurafiscal","by":"<e-mail>","at":"<ISO>"}` (auditoria da troca, #381 S3); a leitura continua aceitando a string simples antiga. Voltar para uma versão anterior do ERP lê o objeto como `direct` (falha segura).
- **O que a flag decide**: só a conexão usada para **emitir notas novas**: `direct` → conector padrão da categoria `fiscal` (como sempre);
  `aurafiscal` → conexão da categoria `fiscal_gateway`. O AuraFiscal tem categoria própria de propósito: se morasse em `fiscal`, criá-lo ou
  "Tornar padrão" trocaria o provedor do tenant sem passar pela flag.
- **Notas já emitidas** guardam `provider` (`aurafiscal` ou o provedor direto) e `connection_id`. `loadInvoice`/reconciliador resolvem a conexão **pela nota**,
  nunca pela flag ⇒ consulta, reconciliação de 60 s, cancelamento, CC-e e PDF/XML seguem no backend que emitiu. Por isso **não há coluna nova**
  (nenhuma migration em `modules/fiscal/migrations`): a informação já está na nota. A API de notas devolve `backend: 'direct'|'aurafiscal'`.
- **Troca** (`PUT /api/modules/fiscal/backend {backend, confirm:true}`, só admin): para `aurafiscal` exige `AURAFISCAL_URL` no servidor, conexão `fiscal_gateway`
  **testada** (`status=ok`) e `GET /health` do serviço respondendo. Voltar a `direct` é sempre permitido (**rollback**). A tela mostra quantas notas
  ainda estão em andamento em cada backend.
- **Denegada**: o adapter devolve `{status:'rejected', denied:true, providerStatus:'denied'}`; o ERP mostra "Denegada" (`denied` na API de notas, derivado de
  `provider_status='denied'`, sem coluna nova) e não permite CC-e.

### Variáveis de ambiente no container da **API do tenant** (ERP)

| Variável | Obrigatória p/ `aurafiscal` | Descrição |
|---|---|---|
| `AURAFISCAL_URL` | sim | Base do serviço, pela rede Docker (ex.: `http://aurafiscal:3010`). Com `NODE_ENV=production`, `http` só vale para host privado (nome Docker sem ponto, loopback, 10/172.16-31/192.168, `.internal`); fora disso exige `https` (#381 S2). **Só por env**: nunca por conexão/usuário (evita apontar a chave do tenant para um destino arbitrário) |
| `TENANT_SLUG` | sim (já existe) | Slug no JWT. Nunca vem de entrada de usuário |
| `AURAFISCAL_TENANT_KEY` | uma das duas | Chave derivada `K_t` (64 hex). Alternativa: campo secreto **Chave do tenant** da conexão (cofre AES-GCM do ERP, tem prioridade) |
| `AURAFISCAL_TIMEOUT_MS` | não | Timeout por chamada (padrão 45000; 200–120000) |
| `CONNECTORS_KEY` | produção (já existe) | Chave do cofre de conectores do ERP |

### Gerar a chave derivada do tenant (`K_t`)

No ambiente do **AuraFiscal** (onde está o segredo-mestre; **não** no chat, **não** em log):

```bash
cd services/aurafiscal
AURAFISCAL_SERVICE_SECRET=<mestre> node src/auth.js staging2     # imprime K_t em hex (64 caracteres)
```

Guarde `K_t` só no container da API de `staging2` (`AURAFISCAL_TENANT_KEY`) **ou** cole no campo "Chave do tenant" da conexão. Um `K_t` não vale para outro slug.

### Mapeamento de resultados (adapter → ERP)

| Situação | Resultado no ERP |
|---|---|
| 201/200 com `id` | status do serviço (`processing/authorized/rejected/cancelled/error`), `external_id` = id da nota no AuraFiscal, número/série/chave/protocolo |
| `denied=true` | `rejected` + `denied` (terminal, sem CC-e) |
| timeout, rede, 408, 5xx (exceto 501), 3xx, 2xx sem id | `processing` + `uncertain` — **nunca** `error`; o reconciliador resolve (`find` por `Idempotency-Key` → `refresh`) |
| 429, ou 503 com `code:'rate_limited'` | `error` + `retryAfterSec`: o serviço **garante que nada foi gravado**; pode emitir de novo |
| 401/404 empresa/409/422/501 | `error` com mensagem sanitizada (nada foi criado) |
| refresh/find falhou | `checkFailed` / `inconclusive` (nunca decide) |
| cancel 200 / 202 | `{ok, confirmed:true}` / `{ok, confirmed:false}` (confirma depois pela consulta) |
| cancel/CC-e recusado (409, 502 `cancel_refused`…) | `{ok:false}`; sem resposta → `{ok:false, network:true}` |
| CC-e 201 / 202 | `{ok, confirmed}` / `{ok:false, network:true}` (o ERP marca `unknown` e **não reenvia sozinho**) |

`Idempotency-Key` = id da nota do ERP (`integrationId`). Reenviar a mesma emissão devolve a **mesma** nota (200 + `Idempotent-Replay`), então uma resposta
perdida nunca duplica nota.

### Notificação (webhook do Spedy)

O Spedy notifica **o AuraFiscal** (`POST /v1/webhooks/spedy`, público, assinatura Standard Webhooks) — o ERP **não** ganhou endpoint novo e o provider
`aurafiscal` não tem URL de webhook. O ERP concilia pelo reconciliador de 60 s (`lib-invoices.js`), que chama `adapter.refresh` →
`POST /v1/invoices/:id/refresh`; o AuraFiscal também reconcilia por conta própria e já aplica o webhook na nota. O botão "Consultar situação" faz o mesmo na hora.

### Limitações e riscos conhecidos

- **Serviço fora do ar**: emissão vira `processing/uncertain` (conferida depois); consulta, cancelamento, CC-e e documentos falham com mensagem clara até voltar. O teste de conexão e a troca de backend exigem `GET /health` ok.
- **Numeração da CC-e**: o `seq` do ERP é só do histórico local; a sequência válida é a do AuraFiscal. "Liberar número" no ERP não libera no serviço (não há endpoint — F4). Na prática um novo envio ganha o próximo número no serviço.
- **Ambientes**: a conexão `homologacao`↔empresa `sandbox` e `producao`↔`production`; o teste recusa divergência e recusa empresa `mock` em produção. A trava de produção do ERP (`productionEnabled`) e a do AuraFiscal (`productionEnabled` da empresa) são independentes: as duas precisam estar liberadas.
- **Auditoria** (#381 S4): as rotas do ERP põem o e-mail do usuário em `conn.actor` e o cliente envia `X-Aura-Actor` (ASCII, até 120); o serviço grava em `createdBy`/`requestedBy`. O contrato `emit/cancel/correct` dos adapters não mudou.
- **Nota viva no serviço sem linha viva no ERP** (#381 C3): `409 order_has_live_invoice` vira `processing+uncertain` com o `externalId` da nota do serviço; o ERP a adota e o refresh traz o estado. **Liberar reemissão** de nota do AuraFiscal consulta o serviço antes (`find`); se ele tiver a nota, o ERP a adota e NÃO libera.
- **Reconciliador** (#381 C4): notas do AuraFiscal não têm aviso (webhook) no ERP; o recuo é de 1, 2, 4 e 5 min (teto 5), contra 1…60 min dos provedores diretos.
- **Validar em sandbox real** (F3): os pontos "VALIDAR NO SANDBOX" do gateway Spedy continuam valendo; F2 só usa `mock` até lá.

### Ligar em staging2 (passo a passo — **nada disto foi executado**)

> Subir/recriar container com rota no Traefik exige confirmação do Hely (riscos, domínios afetados). Para o mock basta rede interna: **sem rota pública**.

1. **Container AuraFiscal (staging2)** — Hely confirma antes. Imagem a partir de `services/aurafiscal/Dockerfile`; redes `supabase_supabase_net` (banco) e a rede onde a API de staging2 enxerga o nome do container; `--memory 256m --memory-swap 256m --cpus 0.5`; `stop → rm → run` (nunca `restart`). Env: `AURAFISCAL_SERVICE_SECRET` (aleatório 32+ bytes), `AURAFISCAL_VAULT_KEY`, `PG*`/`DATABASE_URL`, `AURAFISCAL_ENABLE_MOCK=true`. Sem labels Traefik para o mock (webhook público só no F3).
2. **Chave do tenant**: gerar `K_t` para `staging2` (comando acima) e guardar onde só a API de staging2 lê.
3. **API de staging2**: acrescentar `AURAFISCAL_URL=http://<nome-do-container>:3010` (e `AURAFISCAL_TENANT_KEY=<K_t>`, ou usar o campo da conexão). Deploy da branch `staging2` pelo fluxo normal (API + build do ERP). Container da API recriado só com confirmação do Hely.
4. **Empresa de teste no AuraFiscal** (gateway `mock`, sandbox): `POST /v1/companies` com JWT do tenant `staging2`:
   `{"cnpj":"<CNPJ da empresa de teste do tenant>","legalName":"…","taxRegime":"simples","provider":"mock","environment":"sandbox","providerApiKey":"mock-api-key-123","address":{…UF/IBGE/CEP…}}` → copie o `id`. O CNPJ precisa ser o da empresa emitente dos pedidos de teste.
5. **ERP › Configurações › Conectores › Fiscal (AuraFiscal)**: configurar **AuraFiscal** em Homologação com o ID da empresa (e a chave, se não for pela variável) → **Testar conexão** (deve dizer "AuraFiscal no ar… empresa … em homologação via mock").
6. **ERP › Notas fiscais › Backend fiscal** (admin): conferir os requisitos, **Verificar serviço agora** e **Trocar para AuraFiscal**.
7. **Validar com o gateway `mock`** (o documento do cliente decide o desfecho): `...555`/qualquer → autoriza na hora · `...000` rejeitada · `...111` **denegada** · `...222` desfecho desconhecido (uncertain, resolve na consulta) · `...333` lenta (processando → autoriza em 2 consultas). Roteiro:
   - emitir um pedido faturado → NF autorizada, origem "AuraFiscal"; emitir de novo o mesmo pedido → bloqueado (nota viva);
   - **Consultar situação**, baixar **PDF e XML**, enviar **Carta de correção**, **Cancelar**;
   - cliente `...333`: ver "Aguardando autorização"; a nota autoriza na 2ª consulta (clique em Consultar situação duas vezes, ou espere o reconciliador, que recua 1, 2, 4 min);
   - cliente `...111`: "Denegada", sem botão de carta; `...000`: rejeitada com a mensagem;
   - **derrubar** o container do AuraFiscal e emitir: nota fica "processando, não confirmado", **sem duplicar** ao religar; consulta/cancelamento falham com mensagem clara;
   - **rollback**: voltar para "provedor direto", emitir com o conector antigo (Simulador) e confirmar que as notas AuraFiscal continuam abrindo PDF/XML e sendo canceláveis;
   - tenant com a flag no padrão: nenhuma chamada ao AuraFiscal (conferir logs do serviço).
8. **Só depois**: trocar o gateway da empresa para `spedy`/sandbox (F3, com CNPJ+A1 reais de teste e webhook público).

### Rodar o teste do adapter

```bash
node services/api/scripts/test-fiscal-aurafiscal.mjs   # sem banco, sem rede externa; sobe o AuraFiscal em memória (gateway mock)
```

## Plano

| Fase | Entrega | Critério de pronto |
|---|---|---|
| **F1** (este) | Serviço incubado, contrato v1, Spedy corrigido, mock, testes | `npm test` verde; nenhum deploy |
| **F2** (#373 — código pronto) | Adapter `aurafiscal` no ERP (mesmo contrato) + flag por tenant `fiscal_backend=direct\|aurafiscal`; conexão e aba "Backend fiscal" no ERP | Tenant `staging2` emite no sandbox (gateway `mock`, depois Spedy) via AuraFiscal; `direct` segue intacto; rollback = trocar a flag |
| **F3** | Container + Traefik + banco em staging2; webhook público; Spedy sandbox ponta a ponta com CNPJ+A1 reais de teste; metering e alertas (notas presas, 429, falhas de webhook) | Ciclo completo: emitir, webhook, cancelar, CC-e, PDF/XML no sandbox |
| **F4** | Produção para o 1º tenant (fastmalhas): `productionEnabled`, runbook, backup do schema; gateway **secundário** (NFE.io ou PlugNotas) para contingência; liberação manual de nota presa; reprocessamento de webhooks `failed` | 1ª NF-e real; simulação de queda do Spedy |
| **F6** (decisão do Hely, 23/12/2026) | **Fonte de verdade fiscal**: (1) base pública versionada por vigência (NCM Siscomex, TIPI, CEST/ST Confaz 142/2018, alíquotas ICMS por UF, MVA, CFOP, cClassTrib IBS/CBS); (2) motor de regras: o chamador manda fatos (emitente, destinatário, NCM, origem, operação, valores) e recebe CFOP/CST/alíquotas; (3) **perfis por ramo/setor** (CNAE + UF + regime → pacote de regras) que o Aura Platform consulta e carrega como padrão, com as exceções de cada cliente aprovadas pelo contador; o AuraFiscal **não** mantém cadastro de empresas, só o vínculo mínimo CNPJ ↔ credencial do provedor (A1 fica no provedor) e recebe os dados da empresa em cada nota (decisão do Hely, 24/12/2026); (4) crítica pré-emissão e análise de divergências (emitidas e de entrada). O ERP e os demais produtos mandam só fatos do negócio; validação local vira ajuda de tela | Ordem: base pública (NCM, TIPI, CEST) e perfis **(feito)** → motor de regras **(feito para vendas; falta o ERP consumir)** → rota de crítica |
| **F5** | Produto: cobrança por nota (metering → AuraPay), painel multi-tenant, onboarding de empresa/certificado, NFC-e/NFS-e, inutilização, relatórios, regime normal | Venda para tenants além do ERP |

## Base fiscal pública e perfis por ramo (F6, 1ª entrega)

Referência única para todos os produtos Aura: sem `tenant_slug` e sem dado de empresa. O motor de regras usa esses perfis (seção abaixo). Crítica e divergências ficam para depois.

**Fontes** (`src/base/sources.js`): NCM do Siscomex (reserva: BrasilAPI), TIPI da Receita, CEST do Confaz (Convênio 142/2018) e CNAE do IBGE.
O serviço baixa sozinho; se um site estiver fora do ar, dá para enviar o arquivo original pela tela.

**Vigência**: cada mudança fecha a versão anterior na véspera e abre outra; nada é sobrescrito. A data vem da fonte quando ela informa (NCM e CEST) e,
na falta, é a da carga (TIPI e CNAE). O CEST já entra com o histórico que o Confaz publica, desde 01/01/2019. As demais tabelas só têm histórico a partir da 1ª carga.
Carga com falha, com poucas linhas ou com queda acima de 20% é recusada, fica registrada e a versão anterior continua valendo.

**Perfis** (`src/base/profiles.js`): CNAE (completo ou prefixo) + UF (ou todas) + regime → CFOP por operação, tributos e exceções por NCM. Ciclo rascunho → aprovado → arquivado,
com nome e data de quem aprovou. Aprovado não se edita: nova versão encerra a anterior. `rules.nfe` usa as mesmas chaves de `config.nfe` da empresa.

| Rota (token de serviço) | O que devolve |
|---|---|
| `GET /v1/profiles/match?cnae&uf&regime&date?` | O perfil aprovado que atende a empresa na data. Vence o CNAE mais específico e depois a UF. `404 no_profile` se não houver |
| `GET /v1/profiles` | Perfis aprovados, sem as regras |
| `GET /v1/base/ncm/:codigo?date?` | NCM, hierarquia, IPI (com EX), CEST e histórico. `valid` diz se o código vale na data |
| `GET /v1/base/ncm?q` · `GET /v1/base/cnae?q` | Busca por código ou descrição |
| `GET /v1/base/cest?ncm` | CEST que citam o NCM (não significa que há ST: isso é de cada estado) |
| `GET /v1/base` | Situação de cada tabela |
| `POST /v1/taxes/calculate` | Impostos de uma venda. Ver [Motor de regras](#motor-de-regras-f6-post-v1taxescalculate) |

**Tela**: `/admin/`. Cada pessoa tem login próprio, com papel `admin` (tudo) ou `contador` (cria, edita e aprova perfis, mas não carrega tabelas).
Gere a entrada com `node src/admin/auth.js <email> "<nome>" <admin|contador>` (pede a senha) e junte numa lista JSON em `AURAFISCAL_ADMIN_USERS`.
No primeiro start entra um perfil modelo em rascunho (fabricante de calçados, SP, Presumido) com os valores da NF-e de teste, para o contador conferir.

## Motor de regras (F6): `POST /v1/taxes/calculate`

O chamador manda só os fatos da venda; o serviço devolve CFOP, CST/CSOSN, alíquotas e valores por item, a partir do perfil **aprovado** do ramo
(rascunho nunca calcula: `404 no_profile`). Não grava nada. O cálculo é o mesmo da emissão (`taxes.js`).

```jsonc
{ "date": "2026-12-28",                       // opcional, padrão hoje
  "operation": "venda_producao",              // ou venda_revenda; pode vir no item, que prevalece
  "issuer": { "cnae": "1539400", "uf": "SP", "regime": "presumido" },
  "buyer": { "uf": "PR", "ieIndicator": 1, "finalConsumer": false },   // finalConsumer: padrão true só para ieIndicator 9
  "items": [ { "code": "SKU1", "ncm": "64039990", "origin": 0, "total": 300, "cest": "…" } ] }   // cest e operation opcionais
```

Resposta: `profile` (id, versão e aprovação, para guardar junto da nota), `items[]` com `cfop`, `csosn`, `cest`, `benefitCode` (cBenef), `taxes`, `amounts` e a exceção usada (`rule`),
`totals` e `alerts`. `items[].taxes` e `isFinalCustomer` já estão no formato de `POST /v1/invoices`: copiando os dois, a nota sai com os mesmos centavos.

- **422 `not_covered`**: alguma regra falta. Vem `problems[]` com o item e o motivo, e nada é calculado. **422 `invalid_facts`**: dado ausente ou inválido.
- **`alerts`** não bloqueiam: IPI do perfil diferente da TIPI, NCM que aparece na lista do CEST, IPI na revenda, tabela NCM não carregada.
- **CFOP** vem do perfil. O motor só troca pelo que o próprio CFOP define: 6101→6107 e 6102→6108 (não contribuinte de outro estado), 5102→5405 (ICMS já retido por ST).
- **ICMS interestadual**: 4%, 7% ou 12% pela origem e pelos estados. Se o CST interno não for 00, o perfil precisa dizer o interestadual (`icmsCstInterstate`), porque redução e isenção costumam valer só dentro do estado.
- **IPI na base do ICMS** quando o comprador é consumidor final. Vale também na emissão, que aceita `payload.isFinalCustomer`.
- **IBS/CBS por data**: CBS 0,9% e IBS 0,1% em 2026; CBS 10,4% e IBS 0,05% + 0,05% de 01/01 a 28/02/2027, ainda como teste, fora do total; cobrados e no total desde 01/03/2027 ([comunicado RFB/CGIBS](https://www.gov.br/fazenda/pt-br/canais_atendimento/imprensa/notas-conjuntas/comite-gestor-do-IBS-e-receita-federal-emitem-comunicado-conjunto-sobre-adiamento-da-reforma-tributaria)).

### Notas a partir de 01/03/2027

As regras ficam em `taxes.js` e valem igual no motor e em `POST /v1/invoices`, pela data da emissão (São Paulo). Até 28/02/2027 nada muda.

- **CBS 10,4% e IBS 0,05% + 0,05%** passam a ser cobrados: `totals.invoice` = produtos + IPI + CBS + IBS. O preço do item é o de sempre, com ICMS e sem CBS/IBS, que entram por cima (`amountIncludesIbsCbs: false` no Spedy).
- **PIS e COFINS** acabam: o grupo não é enviado, nem zerado (o Spedy recusa com `SPD008`). Em `items[].taxes` eles somem; em `amounts` e `totals` ficam 0.
- **CBS e IBS na base do ICMS**: o perfil precisa responder em `icmsBaseIncludesIbsCbs` (na tela, "CBS e IBS na base do ICMS"). SP entende que entram (RC 33.083/2026 e 40.123/2026), mas o tema é discutido na Justiça. Sem a resposta a venda é recusada.
  Exemplo, R$ 300 em SP a 18%: entrando, ICMS R$ 58,56 e nota de R$ 325,35; não entrando, ICMS R$ 54,00 e nota de R$ 325,82.
- **Recusados com o motivo**: NF-e do Simples e do MEI (leva a alíquota efetiva da empresa no Simples), NFS-e do Presumido e do Real, IPI maior que zero (a lista da Zona Franca de Manaus ainda é preliminar),
  NCM que pode ter Imposto Seletivo, IBS/CBS com CST diferente de 000, e datas de 2028 em diante (a CBS é fixada ano a ano).
- **Fontes**: [comunicado RFB/CGIBS](https://www.gov.br/receitafederal/pt-br/assuntos/noticias/2026/dezembro/comunicado-conjunto-receita-federal-do-brasil-2013-rfb-e-comite-gestor-do-ibs-2013-cgibs), LC 214/2025, NT 2026.008 v1.01 e a documentação da API do Spedy. O acordo que definiu a data ainda depende de referendo do STF.

**Ainda não coberto (recusa com o motivo)**: DIFAL na venda a não contribuinte de outro estado,
cálculo de ST (CSOSN 201 a 203), crédito do Simples (CSOSN 101), IBS/CBS com CST diferente de 000, operações que não são venda, frete e desconto.
**Não verificado pelo motor**: FCP nas vendas internas. **Conferir com o contador**: se PIS/COFINS deve excluir o ICMS da base (hoje usa o valor cheio, como na nota de teste).

## Assinatura paga no AuraPay ⇒ NFS-e da AuraWorx

`POST /v1/integrations/aurapay/webhook` recebe o webhook OUT do AuraPay (`X-AuraPay-Signature: sha256=<hmac do corpo bruto>`).
`subscription.activated` e `subscription.renewed` (só disparados depois do pagamento confirmado) emitem uma NFS-e da empresa
emissora; os outros eventos são ignorados. Uma nota por período: `Idempotency-Key` e `orderId` = `aurapay:<subscription_id>:<AAAA-MM-DD do início do período>`,
então a reentrega do mesmo evento devolve a mesma nota. O tomador (nome, e-mail, CPF/CNPJ) vem de `GET /v1/customers/:id` do AuraPay;
os códigos do serviço vêm de `config.nfse` da empresa emissora. Cliente sem CPF/CNPJ: responde 200 sem nota e loga `SEM nota`.

| Variável | Uso |
|---|---|
| `AURAPAY_WEBHOOK_SECRETS` | segredo(s) do registro em `aurapay.product_webhooks` (vírgula = rotação). Vazio = integração desligada (503) |
| `AURAPAY_URL`, `AURAPAY_API_KEY` | leitura do cliente no AuraPay |
| `AURAPAY_BILLING_TENANT` | tenant do AuraFiscal onde está a empresa emissora (ex.: `auraworx`) |
| `AURAPAY_BILLING_COMPANY_ID` ou `AURAPAY_BILLING_CNPJ` | empresa emissora |
| `AURAPAY_PRODUCT_NAMES` | JSON `{"auraself":"AuraSelf",...}` para a descrição da nota |

No AuraPay, registrar um webhook por produto (`POST /v1/product-webhooks`) com `event_types` `subscription.activated` e `subscription.renewed`.
Fumaça no sandbox real: `SPEDY_API_KEY=… node scripts/aurapay-sandbox.mjs [config-nfse.json]`.
