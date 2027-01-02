#!/bin/sh
# Publica o AuraFiscal na staging2 sem tirar do ar: o novo sobe ao lado, com a mesma configuração, e só recebe trabalho depois de saudável.
# Falhou antes da troca: apaga o novo e o atual segue. Falhou depois: religa o anterior. Migrations são sempre aditivas: os dois convivem por segundos.
# Só mexe em aurafiscal-staging2, -next e -previous. Autorizado pelo Hely em 02/01/2027 só para a staging2; produção exige "pode publicar".
# Uso: sh deploy/staging2.sh <sha>   (na raiz do repositório, com o Docker da VPS)
set -eu
SHA=$(printf %s "$1" | cut -c1-7); C=aurafiscal-staging2; NEXT=$C-next; PREV=$C-previous; NET=tenant_staging2_net; IMG=aurafiscal:$SHA
say() { echo "[deploy] $*"; }
state() { docker inspect "$1" --format '{{.State.Health.Status}}' 2>/dev/null || echo ausente; }
healthy() { i=0; while [ $i -lt 40 ]; do [ "$(state "$1")" = healthy ] && return 0; [ "$(docker inspect "$1" --format '{{.State.Running}}' 2>/dev/null)" = true ] || return 1; i=$((i+1)); sleep 2; done; return 1; }

docker inspect $C >/dev/null; OLD_IMG=$(docker inspect $C --format '{{.Config.Image}}')
docker build -q -t "$IMG" . >/dev/null; say "imagem $IMG pronta (no ar: $OLD_IMG)"

T=$(mktemp -d); trap 'rm -rf "$T"' EXIT; chmod 700 "$T"
# a configuração vem do container atual; o que é da imagem (PATH, versões) não se copia
docker inspect $C --format '{{range .Config.Env}}{{println .}}{{end}}' | grep -E '^(DATABASE_URL|PG[A-Z]+|AURAFISCAL_[A-Z_]+|AURACERTIFY_[A-Z_]+|AURAPAY_[A-Z_]+|SPEDY_[A-Z_]+|PORT|NODE_ENV|NODE_OPTIONS)=' > "$T/env"
docker inspect $C --format '{{range $k,$v := .Config.Labels}}{{$k}}={{$v}}{{println}}{{end}}' | grep '^traefik' > "$T/labels"
grep -q '^traefik.docker.network=prod_default$' "$T/labels" || { say "label de rede do Traefik ausente: parado"; exit 1; }

docker rm -f $NEXT >/dev/null 2>&1 || true
docker create --name $NEXT --restart unless-stopped --memory 256m --memory-swap 256m --cpus 0.5 --network prod_default --env-file "$T/env" --label-file "$T/labels" "$IMG" >/dev/null
docker network connect supabase_supabase_net $NEXT; docker start $NEXT >/dev/null
undo() { say "novo não ficou saudável: o atual segue no ar"; docker logs --tail 30 $NEXT 2>&1 | sed -E 's#://[^@ ]+@#://***@#g'; docker rm -f $NEXT >/dev/null; exit 1; }
healthy $NEXT || undo
docker exec $NEXT node -e "Promise.all(['/health','/admin/'].map(p=>fetch('http://127.0.0.1:'+(process.env.PORT||3010)+p).then(r=>{if(!r.ok)throw Error(p+' '+r.status)}))).catch(e=>{console.error(e.message);process.exit(1)})" || undo
# o nome que a API usa passa a responder pelos dois; só então o antigo sai, terminando o que já começou
docker network connect --alias $C $NET $NEXT; sleep 2
# o antigo perde o nome (a API já não o acha), avisa que está saindo (o Traefik o tira da rota) e só então para
LEFT=$C-saindo; docker rm -f $LEFT >/dev/null 2>&1 || true; docker rename $C $LEFT
back() { say "$1: religando o anterior"; docker rename $LEFT $C; docker start $C >/dev/null 2>&1 || true; docker rm -f $NEXT >/dev/null; exit 1; }
if docker exec $LEFT grep -q SIGUSR2 src/server.js; then docker kill --signal=USR2 $LEFT >/dev/null; i=0; while [ $i -lt 25 ] && [ "$(state $LEFT)" = healthy ]; do i=$((i+1)); sleep 2; done; sleep 2; fi
docker stop -t 15 $LEFT >/dev/null
if ! docker run --rm --network $NET "$IMG" node -e "fetch('http://$C:3010/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"; then back "novo não responde pelo nome"; fi
docker rm -f $PREV >/dev/null 2>&1 || true
docker rename $LEFT $PREV; docker rename $NEXT $C; say "no ar: $IMG. Anterior guardado em $PREV ($OLD_IMG)"
# imagens antigas: ficam as 5 últimas e as que algum container usa
docker images aurafiscal --format '{{.CreatedAt}}|{{.Repository}}:{{.Tag}}' | sort -r | tail -n +6 | cut -d'|' -f2 | while read -r i; do [ -z "$(docker ps -aq --filter "ancestor=$i")" ] && docker rmi "$i" >/dev/null 2>&1 && say "imagem antiga removida: $i" || true; done
