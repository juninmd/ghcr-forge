<div align="center">

<img src="src/logo.svg" alt="Logo do ghcr-forge: um container na bigorna" width="112" height="112" />

# ghcr-forge

</div>

CI self-hosted mínima: **webhook do GitHub → `docker build` → GHCR → tag fixada no repo de charts**.
O build e o deploy rodam no host, sem minuto de Actions; os portões de qualidade e segurança
usam os workflows enxutos de `juninmd/base-actions@main`.

![Painel do ghcr-forge com um build em andamento, um que falhou com o motivo e um publicado](docs/readme/dashboard.png)

Nasceu de dois problemas concretos:

1. **Actions bloqueado por billing** — o push acontece, o build não, e o deploy vira ritual manual.
2. **A armadilha do `:latest`** — o ArgoCD reporta `Synced` enquanto o pod roda código velho,
   porque a tag mutável não mudou. Aqui o chart recebe `sha-<commit>`: se o commit muda, o
   manifesto muda, e o ArgoCD **tem** que sincronizar.

```
push ─▶ /hooks/github ─▶ [fila SQLite] ─▶ worker ─▶ git checkout <sha>
                                                  ─▶ docker build -t :sha-xxxx -t :latest
                                                  ─▶ docker push (ambas)
                                                  ─▶ repo de charts: image.tag = "sha-xxxx" + commit
                                                  ─▶ Telegram
```

## Veja funcionando

Sem Docker, sem token e sem GitHub (precisa de Bun e git, em Linux ou macOS):

```bash
git clone https://github.com/juninmd/ghcr-forge.git
cd ghcr-forge
bun install
bun run demo          # painel em http://localhost:8080, Ctrl+C apaga tudo
```

A demonstração sobe o forge contra repositórios git locais e manda webhooks assinados. Fila,
checkout, log e commit no repo de charts são os de verdade; só o `docker` é falso.

![Saída da demonstração: dois builds publicados, um com erro, e o values.yaml com a tag fixada pelo commit](docs/readme/demo.png)

## Subindo

```bash
bun install
cp .env.example .env          # GITHUB_TOKEN, WEBHOOK_SECRET, API_TOKEN
cp repos.example.json repos.json
bun run start                 # http://localhost:8080 (Bun carrega .env sozinho)
```

Outros comandos: `bun run dev` (watch), `bun test` e `bun run typecheck` (`tsc --noEmit`).

O processo **recusa subir** sem `GITHUB_TOKEN`, `API_TOKEN` e `WEBHOOK_SECRET`. Gere os dois
últimos com `openssl rand -hex 32`.

O `GITHUB_TOKEN` precisa de **`write:packages`** (push no GHCR) e **`repo`** (clonar os fontes e
commitar no repo de charts). O token efêmero do Actions não serve; `gh auth token` costuma servir.

### Docker

```bash
docker build -t ghcr-forge .
docker run -d --name ghcr-forge -p 8080:8080 \
  --env-file .env \
  --group-add "$(stat -c '%g' /var/run/docker.sock)" \
  -v /var/run/docker.sock:/var/run/docker.sock \
  -v $PWD/repos.json:/config/repos.json:ro \
  -v forge-data:/data \
  ghcr-forge
```

> O container roda como usuário `bun` (não-root); `--group-add` dá a ele acesso ao
> socket do daemon do host. O socket montado dá controle do daemon do host ao container.
> É o preço de um builder que usa o Docker do host — mantenha a porta fora da internet
> aberta e exponha só o `/hooks/github` via Ingress.

### Webhook no GitHub

Repo → Settings → Webhooks → Add:

- **Payload URL**: `https://forge.seu-dominio/hooks/github`
- **Content type**: `application/json`
- **Secret**: o mesmo `WEBHOOK_SECRET`
- **Events**: só `push`

## Catálogo (`repos.json`)

É a **allowlist**: assinatura válida de um repo que não está aqui não constrói nada.

```json
[
  {
    "name": "loja",
    "repo": "acme/loja",
    "image": "ghcr.io/acme/loja",
    "branch": "main",
    "dockerfile": "Dockerfile",
    "context": ".",
    "buildArgs": { "NODE_ENV": "production" },
    "chart": {
      "repo": "acme/charts",
      "path": "charts/loja/values.yaml",
      "key": "image.tag"
    }
  }
]
```

Sem o bloco `chart`, o forge só publica a imagem. Com ele, fecha o ciclo GitOps.
`kill -HUP <pid>` recarrega o catálogo sem derrubar builds em andamento.

## Guardrails e CI

Os workflows em `.github/workflows/` chamam os reusable workflows centrais em `@main`:

| workflow | gatilhos | papel |
|---|---|---|
| `validate.yml` | `pull_request`, `push` main | `reusable-validate.yml`: typecheck (`bun run build`), testes, lint e audit |
| `security.yml` | `pull_request`, `push` main, dispatch | `reusable-security-scan.yml`: Gitleaks + TruffleHog no histórico git |
| `sast.yml` | `pull_request`, `push` main, dispatch | `reusable-sast.yml`: TruffleHog, Trivy, Semgrep e zizmor no filesystem |
| `comments-scan.yml` | issues, PRs, reviews e dispatch | `reusable-comments-scan.yml`: segredos colados fora do git |
| `docker.yml` | `pull_request`, `push` main, dispatch | `reusable-docker-build.yml`: build no PR e push no main |

Todos declaram `permissions: contents: read` no topo e concedem só o necessário no job.
Não há cron próprio: os scans rodam em PR/push e sob demanda.

O `docker.yml` publica em `ghcr.io/juninmd/ghcr-forge`. O pacote no GHCR nasceu de um push
do forge com PAT e só fica visível ao `GITHUB_TOKEN` do Actions depois de vinculado ao
repositório; por isso o `Dockerfile` e cada build do forge carregam o label
`org.opencontainers.image.source` apontando para este repo.

## Estrutura

| arquivo | papel |
|---|---|
| `src/index.ts` | entrypoint: valida segredos, sobe servidor, worker e recarga por SIGHUP |
| `src/server.ts` | HTTP: webhook HMAC, `/api/*` com bearer, `/health` e dashboard |
| `src/queue.ts` | fila SQLite com dedupe de jobs pendentes e índices de consulta |
| `src/worker.ts` | loop serial que reivindica jobs, executa e notifica |
| `src/build.ts` | checkout do commit, `docker build`/`push` e bump do chart |
| `src/runner.ts` | spawn com saída linha a linha, limite de tempo e `redact()` de credenciais |
| `src/github.ts` | verificação de assinatura, parse do push e auth do git |
| `src/yaml.ts` | edição cirúrgica do `values.yaml` preservando comentários |
| `src/dashboard.ts` | HTML read-only da fila e do catálogo, com `src/logo.svg` embutido |
| `src/telegram.ts` | notificações com fallback de Markdown inválido |
| `src/config.ts`, `src/types.ts` | env, validação do catálogo e contratos |
| `.github/workflows/` | guardrails de validação, segurança, SAST, comments-scan e Docker |
| `scripts/demo.ts` | o forge inteiro com git local e `docker` falso |
| `docs/` | capturas da demonstração e evidências de mudança |

## API

Tudo em `/api/*` exige `Authorization: Bearer $API_TOKEN`.

| rota | o quê |
|---|---|
| `GET /health` | público, para probe do k8s |
| `GET /` | dashboard read-only da fila; recarrega a cada 5 s enquanto há build pendente |
| `POST /hooks/github` | webhook (HMAC sha256 obrigatório) |
| `GET /api/repos` | catálogo carregado |
| `GET /api/jobs?limit=30` | histórico (limit entre 1 e 200; inválido cai em 30) |
| `GET /api/jobs/:id` | um job |
| `GET /api/jobs/:id/log` | log do build, já sem credenciais, linha a linha enquanto ele roda |
| `POST /api/build` | dispara na mão: `{"repo":"loja"}` (ou `{"repo":"...","sha":"..."}`) |

```bash
curl -XPOST localhost:8080/api/build \
  -H "authorization: Bearer $API_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"repo":"loja"}'
```

Sem `sha`, constrói o topo da branch — e a tag sai do commit **realmente conferido**,
nunca do que o gatilho disse. `sha` antigo é rollback: move o `:latest` e o chart para ele. Já um
**webhook** de commit mais antigo que o publicado (entrega fora de ordem ou "Redeliver" no GitHub)
só publica a tag imutável; o log diz `latest não movido` / `chart não movido`. Force push que volta
a branch publica normalmente. Quando informado, `sha` precisa ser hexadecimal (7 a 40 caracteres):
ele vai para `git checkout`, então nada que pareça opção ou ref arbitrário é aceito (400). O token da API é comparado em tempo constante, como a assinatura do webhook.

## Decisões de segurança

- **HMAC em tempo constante** (`timingSafeEqual`), com checagem de tamanho antes.
- **A allowlist é o `repos.json`**, não a assinatura: segredo vazado não vira build arbitrário.
- **Toda saída de comando passa por `redact()`** antes de ir para o log em disco: token da URL
  de clone, `--password`, `ghp_*` e campos `token:`/`api_key:` saem mascarados. Coberto por teste.
- **Token fora da linha de comando e do disco**: `docker login --password-stdin` e, no git, header
  `http.extraheader` passado por `GIT_CONFIG_*` no env. O argv (visível em `ps` para qualquer
  usuário) e o `.git/config` dos workspaces nunca têm o token; a URL do remote é regravada sem
  credencial a cada build, o que também limpa configs antigos.
- **`GIT_TERMINAL_PROMPT=0`**: credencial errada falha rápido em vez de travar esperando input.
- **Dashboard não expõe log nem dispara build** — as duas coisas exigem o token.
- Job preso em `running` por queda do processo é marcado como falho no boot: a fila não trava.

## Testes

```bash
bun test          # suíte completa: HTTP, fila, build, chart, Telegram e a demonstração
bun run typecheck # tsc --noEmit
```

O `Runner` (spawn de processo) e o acesso a disco são injetados, então o pipeline inteiro —
clone, build, push, bump do chart — é testado **sem Docker, sem rede e sem GitHub**. Um teste a
mais roda `scripts/demo.ts`, com servidor e git de verdade. Estão
cobertos: dedupe de webhook, branch errada, repo fora do catálogo, falha de build abortando
antes do push, chart que já está na tag certa (não commita), chave inexistente no values.yaml
(falha alto em vez de gravar lixo) e ausência do token em todo log.

A camada HTTP foi validada também contra o servidor de verdade (assinatura inválida → 401,
assinatura válida → job enfileirado, repetição → dedupe, `/api` sem token → 401).

## Build real

O forge já se construiu (dogfooding). `POST /api/build {"repo":"ghcr-forge"}`, 26s:

```
$ docker login ghcr.io -u juninmd --password-stdin
$ git clone https://github.com/juninmd/ghcr-forge.git data/work/ghcr-forge
$ git remote set-url origin https://github.com/juninmd/ghcr-forge.git
$ git checkout --force origin/main
$ git rev-parse HEAD
# juninmd/ghcr-forge@dff84df59e8b -> ghcr.io/juninmd/ghcr-forge:sha-dff84df59e8b
$ docker build ... $ docker push (tag imutável + latest)
```

Conferido depois: o pacote existe no GHCR como **privado** com as duas tags, `docker pull` da
tag imutável traz a imagem, e o container resultante sobe e responde `/health`. O token não
aparece em lugar nenhum do log do job.

**O que ainda não rodou contra o mundo real:** o bump em um repo de charts no GitHub. Ele é testado contra o
runner falso (inclusive o caso de não commitar quando a tag já está certa e o de falhar alto
quando a chave não existe) e, na demonstração, contra um repo git local, mas o primeiro commit
de verdade em um repo de GitOps de produção
é uma decisão consciente, não um efeito colateral de smoke test.

## Limitações conhecidas

- **Um build por vez.** Serial de propósito: build paralelo em homelab briga por CPU e disco.
- **`setYamlValue` é edição de linha, não parser YAML.** Preserva comentários e formatação (o
  que um parser+dump destruiria), mas não alcança chave dentro de item de lista (`- name: x`).
- **Sem retry automático.** Falhou, falhou: o alerta chega no Telegram com o link do log e o
  rebuild é um `POST /api/build`.
- **Sem cache de layer entre builds** além do que o daemon do host já guarda.
