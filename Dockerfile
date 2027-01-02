# ============================================================
# Dockerfile — services/aurafiscal  (AuraFiscal, camada fiscal)
# Contexto de build: A PASTA DO SERVIÇO (autocontido, sem o monorepo):
#   docker build -t aurafiscal:dev services/aurafiscal
#
# Sem labels Traefik de propósito (F1 é incubação). Recriar/rotear exige a checagem do CLAUDE.md
# (avisar riscos, listar domínios, aguardar confirmação) — ver README › "Deploy (futuro)".
# Recursos sugeridos: --memory 256m --memory-swap 256m --cpus 0.5
# ============================================================
FROM node:22-bookworm-slim AS deps
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund --silent

FROM node:22-bookworm-slim AS runner
ENV NODE_ENV=production \
    PORT=3010 \
    NODE_OPTIONS=--max-old-space-size=192
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src
COPY migrations ./migrations
COPY migrations-certify ./migrations-certify
USER node
EXPOSE 3010

# node:slim não tem wget/curl: o healthcheck usa o próprio Node
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3010)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "src/server.js"]
