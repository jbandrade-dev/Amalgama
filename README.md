# Canvas Infinity

## O que é

App desktop local para Windows: um canvas infinito com terminais reais, agentes e um gateway de LLM. Um usuário, uma máquina. Os dados ficam em arquivos JSON na máquina do usuário.

## Arquitetura

```
 Electron (electron/)  ──abre──►  janela com o frontend
                                   │  HTTP + WebSocket
                                   ▼
 Frontend React (src/) ──► Motor Go (backend/)  127.0.0.1:4578  (PTY_PORT)
                                   │  sobe e supervisiona
                                   ▼
                         Gateway LLM Node (server/llm-gateway.mjs)  127.0.0.1:4579  (LLM_GATEWAY_PORT)
```

- `backend/`: motor em Go. Terminais via ConPTY, API HTTP e WebSocket em `127.0.0.1`, porta padrão `4578` (variável `PTY_PORT`).
- `backend/gateway_supervisor.go` e `backend/llm_proxy.go`: o motor inicia o gateway como processo filho, reinicia se ele cair e encaminha `/api/llm/`, `/v1/` e `/v1beta/` para ele.
- `server/llm-gateway.mjs`: gateway de LLM em Node, porta padrão `4579` (variável `LLM_GATEWAY_PORT`). É a única implementação do gateway (proxy, tradução de protocolo, masking, orçamento).
- `src/`: frontend em React.
- `electron/`: casca desktop. Inicia e supervisiona o motor (`engine-supervisor.cjs`) em portas livres, com nonce conferido em `/api/health`, e abre a porta que o motor informar. Com Vite (`dev:electron`), o motor é o do script de dev (4578/4579) e o perfil é separado (`CanvasInfinity-dev`).

## Como rodar

Pré-requisitos: Node 22 (como no CI) e Go (versão em `backend/go.mod`).

Instale as dependências uma vez:

```bash
npm ci
```

Desenvolvimento:

| Comando | O que faz |
|---|---|
| `npm run dev` | Compila o motor Go (`scripts/dev.cjs`), sobe o motor em `127.0.0.1:4578` e o Vite em `http://localhost:5173`. |
| `npm run dev:electron` | Mesmo que `dev`, e abre a janela Electron apontando para o Vite (`scripts/dev-electron.cjs`). |

Build:

| Comando | O que faz |
|---|---|
| `npm run build:go` | Compila `backend/canvas-engine.exe` com a versão do `package.json` e o commit curto (`scripts/build-go.cjs`). |
| `npm run build:web` | Roda `tsc -b` e `vite build`, gerando `dist/`. |
| `npm run build` | Os dois acima. |
| `npm run app` | Abre a casca Electron (`electron .`). |
| `npm start` | Roda `npm run build` e depois `./backend/canvas-engine.exe`. |

Verificação:

| Comando | O que faz |
|---|---|
| `npm run lint` | `oxlint src`. |
| `npm run typecheck` | `tsc -b`. |
| `npm run test:web` | Testes do frontend com Vitest (`vitest run`). |
| `npm run test:node` | Testes do Node em `server/*.test.mjs` (`node --test`). |
| `npm run test:go` | `go test -v ./...` dentro de `backend/`. |
| `npm run test:llm` | Testes do gateway LLM (`server/llm-*.test.mjs`). |
| `npm run test` | `test:web`, `test:node` e `test:go`. |
| `npm run check` | `lint`, `typecheck` e `test`. |

## Gerar o instalador

Pré-requisitos: Windows x64, Node 22, Go (versão em `backend/go.mod`) e `npm ci`. O instalador final precisa ser gerado no Windows (o CI usa `windows-latest`).

| Comando | O que faz |
|---|---|
| `npm run pack:win` | `vite build`, compila o motor e gera o app descompactado em `dist-electron/win-unpacked/` (sem instalador). |
| `npm run dist:win` | Mesmo que o anterior e gera o instalador NSIS `dist-electron/CanvasInfinity-Setup-<versão>.exe` e `latest.yml`. |
| `node scripts/smoke-packaged.cjs` | Depois do `pack:win`: inicia o `canvas-engine.exe` empacotado em portas livres, confere `/api/health` (com nonce) e `/`. |

Como o pacote é montado: o motor vai para `resources/engine/canvas-engine.exe` e `server/*.mjs` para `resources/server/` (o gateway só usa módulos do próprio Node). O gateway roda com o Node do Electron (`ELECTRON_RUN_AS_NODE=1`), então a máquina não precisa de Go nem de Node. A interface vem embutida no motor.

Assinatura: só por variáveis de ambiente `CSC_LINK` (certificado `.pfx`, caminho ou base64) e `CSC_KEY_PASSWORD`. Sem elas o build sai sem assinatura. Nunca coloque o certificado no repositório. No GitHub, crie os secrets `CSC_LINK` e `CSC_KEY_PASSWORD`; o workflow de release os usa se existirem.

Release: `git tag vX.Y.Z && git push --tags` (a tag precisa ser igual à versão do `package.json`). `.github/workflows/release.yml` gera o instalador e cria um Release em rascunho com o `.exe`, o `.blockmap`, `latest.yml` e `SHA256SUMS.txt`. Revise e publique o rascunho à mão.

Atualização automática: `electron-updater` (`electron/auto-update.cjs`) só roda no app instalado e lê `latest.yml` do GitHub Release. Falha de update só vai para o log; nunca derruba o app. Como o repositório é privado, o app instalado precisa de `GH_TOKEN` (leitura de releases) no ambiente, ou os releases devem ser publicados em um local público. Sem isso, a checagem falha em silêncio.

Dados: o app instalado usa `%APPDATA%\CanvasInfinity` (pasta de dados do motor) e `%APPDATA%\canvas-infinity` (dados do Electron, como logins das contas web). O fluxo de desenvolvimento (`npm run dev:electron`, ou qualquer execução com `CANVAS_DEV_PROFILE=1`) usa `CanvasInfinity-dev` e `canvas-infinity-dev`, separados; para o dev enxergar outra pasta, defina `CANVAS_DATA_DIR`. Já `npm run app` a partir do código-fonte continua no perfil normal, o mesmo do app instalado. Desinstalar não apaga nenhuma dessas pastas (`deleteAppDataOnUninstall: false`), então reinstalar mantém os dados. Para apagar tudo, remova as pastas à mão.

## Onde ficam os dados

A pasta de dados é `CANVAS_DATA_DIR` se a variável existir; senão, `%APPDATA%\CanvasInfinity` (`backend/datadir.go`, `resolveDataDir`).

- Estado em arquivos `.canvas-infinity-*.json` (quadros, alertas, ambientes, ledger de sessões, vault, git guard, configuração do LLM).
- `history/`: cópias anteriores de cada arquivo de estado, guardadas antes de cada gravação que muda o conteúdo (veja `RECOVERY.md`).
- `logs/`: `engine.log` e `audit.jsonl`.
- `sessions/`: saída de cada terminal (`<id>.log` e `<id>.json`), para recuperar o histórico se o motor cair. Fica em texto puro, com permissão 0600, no máximo 1 MiB por terminal; apagada ao fechar o terminal, depois de 7 dias sem uso ou quando a pasta passa de 200 MiB. Pode conter segredos impressos no terminal; não entra nos backups. Para desligar, use `CANVAS_SESSION_HISTORY=off` (veja `RECOVERY.md`).
- `backups/`: backups em zip, um por dia automaticamente (retenção de 14 dias, mínimo 3) ou sob demanda em Mission Control, aba Dados. Restaurar vale na próxima inicialização (veja `RECOVERY.md`).
- `.canvas-infinity-keyring`: chave mestra que cifra os segredos em repouso (token do OpenBao, token do ntfy, chaves dos provedores de LLM). Os valores aparecem nos arquivos como `enc:v1:...` (AES-256-GCM). No Windows a chave é protegida com DPAPI: os segredos de um backup só abrem com o mesmo usuário do Windows. Fora do Windows o arquivo tem só permissão 0600 e base64 (ofuscação, não proteção real). O keyring entra nos backups. Ao trocar de máquina ou de usuário do Windows, os tokens precisam ser cadastrados de novo (veja `RECOVERY.md`).

Com a porta pronta, o motor imprime uma linha em stdout (`CANVAS_ENGINE_READY port=<n> gatewayPort=<n>`) e grava `engine.json` na pasta de dados (`port`, `gatewayPort`, `pid`, `startedAt`, `version`; 0600, sem token nem nonce; removido no encerramento limpo). A interface compilada também pode ficar embutida no binário: `npm run build:go` copia `dist/` para `backend/webdist/` antes de compilar.

Ao iniciar, o motor copia (sem apagar os originais) os arquivos de estado antigos que estavam na pasta do projeto, se a pasta de dados ainda não os tiver (`migrateLegacyState`).

## Variáveis de ambiente

| Nome | Padrão | Efeito |
|---|---|---|
| `PTY_PORT` | `4578` | Porta do motor Go. `0` deixa o sistema escolher uma porta livre; a porta real sai na linha `CANVAS_ENGINE_READY`, em `engine.json` e no `/api/health`. |
| `CANVAS_ENGINE_NONCE` | vazio | Se casar com `^[A-Za-z0-9_-]{8,64}$`, é devolvido no campo `nonce` de `GET /api/health`, para o Electron confirmar que fala com o motor que iniciou. Valor inválido é ignorado. |
| `CANVAS_STATIC_DIR` | vazio | Pasta com a interface compilada. Tem prioridade sobre a interface embutida e sobre `<raiz>/dist`. |
| `CANVAS_NODE_PATH` | `node` do `PATH` | Executável Node usado para o gateway LLM. O ambiente do motor (ex.: `ELECTRON_RUN_AS_NODE=1`) é herdado pelo gateway. |
| `CANVAS_GATEWAY_SCRIPT` | `<raiz>/server/llm-gateway.mjs` | Caminho absoluto do script do gateway. Se definido e inexistente, o gateway fica indisponível (sem fallback). |
| `PTY_HOST` | `127.0.0.1` | Endereço de escuta do motor. Fora de loopback, o motor recusa iniciar sem `CANVAS_ALLOW_REMOTE=1`. |
| `CANVAS_ALLOW_REMOTE` | vazio | Com valor `1`, permite `PTY_HOST` que não seja loopback. |
| `CANVAS_DATA_DIR` | `%APPDATA%\CanvasInfinity` | Pasta de dados do motor. |
| `CANVAS_SESSION_HISTORY` | ligado | Com `off` (ou `0`, `false`, `no`), o motor não grava a saída dos terminais em `sessions/` e apaga o que já existia lá ao iniciar. |
| `CANVAS_BACKUP_RETENTION_DAYS` | `14` | Dias de retenção dos backups em `backups/`; os 3 mais recentes nunca são apagados. |
| `CANVAS_ALLOWED_ORIGINS` | vazio | Origens extras aceitas (separadas por vírgula), além de `http://127.0.0.1:<PTY_PORT>` e `http://localhost:<PTY_PORT>`. |
| `CANVAS_UI_TOKEN` | gerado a cada início | Token da interface. Só vale se tiver 32 caracteres ou mais; senão é ignorado. |
| `CANVAS_MAX_PTY_SESSIONS` | `32` | Teto de terminais simultâneos. |
| `CANVAS_MAX_ACP_SESSIONS` | `8` | Teto de sessões de agente ACP simultâneas. |
| `LLM_GATEWAY_HOST` | `127.0.0.1` | Endereço do gateway LLM. |
| `LLM_GATEWAY_PORT` | `4579` | Porta do gateway LLM. `0` faz o motor escolher uma porta livre e repassá-la ao gateway. |
| `LLM_GATEWAY_TOKEN` | vazio | Token do gateway. Sem ele, o gateway recusa tudo, exceto `/api/llm/health`. Quando o motor inicia o gateway, passa o próprio token de UI nesta variável. |
| `LLM_DATA_DIR` | (passada pelo motor, igual a `CANVAS_DATA_DIR`) | Onde o gateway guarda `.canvas-infinity-llm.json`. |
| `LLM_ROOT_DIR` | diretório atual | Raiz usada pelo gateway quando `LLM_DATA_DIR` não está definida. |
| `CANVAS_MCP_URL` | `http://127.0.0.1:4578/mcp` | Endereço do MCP do canvas, usado por `server/canvas-mcp-stdio.mjs`. |
| `CANVAS_SESSION_TOKEN` / `CANVAS_HOOK_TOKEN` | vazio | Token de sessão usado por `server/canvas-mcp-stdio.mjs`. |
| `VITE_DEV_SERVER_URL` | vazio | Em `electron/main.cjs`: se definida, a janela carrega esse endereço e o Electron não inicia motor próprio. |
| `SHELL` | vazio | Shell padrão em sistemas não Windows (`backend/shell_other.go`). |

## Segurança

- O motor só escuta em loopback. `checkBindHost` (em `backend/security.go`) recusa outro `PTY_HOST` sem `CANVAS_ALLOW_REMOTE=1`.
- Requisições precisam de `Host` local (`localhost`, `127.0.0.1` ou `::1`). Isso bloqueia DNS rebinding.
- Origens: lista exata. Qualquer outra origem, inclusive outra porta de localhost, recebe 403.
- Token de UI: `/api/bootstrap` só o entrega quando a requisição vem da própria página (`Sec-Fetch-Site: same-origin`). Quando o token vem da variável `CANVAS_UI_TOKEN`, ele não é entregue por essa rota.
- Orçamento de LLM por sessão, com limites por minuto, por hora e por dia (`server/llm-budget.mjs`). Padrão: desligado, sem limites.
- Logs de auditoria em `logs/audit.jsonl`: eventos como alteração de configuração do vault e do git guard, e aprovações do git guard. Registram nomes e contagens, nunca valores secretos.

### Isolamento por Docker

Só o runtime `docker` é aplicado. Um perfil com `runtime: "docker"` abre o terminal com `docker run --rm -it` (mesmo caminho de PTY/ConPTY das outras sessões).

O que garante:
- Só a pasta do card é montada, em `/workspace`. O motor recusa raiz do disco, a home inteira, a pasta de dados do Canvas, caminhos relativos ou com `..` e `docker.sock`.
- `--network none` para `loopback-only` e `restricted`; `host` usa `bridge` (nunca `--network host`).
- `--cap-drop ALL`, `no-new-privileges`, `--read-only` quando o perfil pede, e limites `cpuLimit` (padrão 2), `memoryLimitMB` (padrão 2048) e `pidsLimit` (padrão 512).
- Variáveis entram só por nome (`-e NOME`); o token de UI, o do gateway e o do hook nunca entram.
- Se o Docker não existe, o daemon está parado ou a imagem não foi baixada, a sessão não abre e mostra o erro. Ela nunca cai para o host em silêncio. O motor não faz `docker pull`: rode `docker pull <imagem>` antes.

O que NÃO garante:
- `smolvm`, `incus` e `wsl` são apenas declarados: a sessão roda no host.
- Perfil `host` (bridge) tem rede de saída. Nada filtra o que o agente alcança nela.
- Segredos do cofre injetados no perfil ficam visíveis dentro do contêiner.
- O contêiner compartilha o kernel do host; não é uma microVM. Vulnerabilidades do Docker ou do kernel não são cobertas.
- Escritas no worktree montado são reais e chegam ao disco do host.
- Sem rede, o agente dentro do contêiner não alcança o gateway de LLM do host.

## CI

`.github/workflows/ci.yml` roda, em `push` para `main` e em todo `pull_request`:

- `web` (Ubuntu, Node 22): `npm ci`, `npm run lint`, `npm run typecheck`, `npx vite build`, `npm run test:web`, `npm run test:node`.
- `go-linux` (Ubuntu): `gofmt -l` (falha se listar algum arquivo), `go vet ./...`, `go test ./...` em `backend/`.
- `go-windows` (Windows): `go vet ./...`, `go test -v ./...`, `go build -o canvas-engine.exe .`, depois os testes de contrato `server/wave2-contracts.test.mjs` e `server/wave3-contracts.test.mjs` contra o motor.
- `package-windows` (Windows): `npm ci`, `npm run pack:win` e `node scripts/smoke-packaged.cjs`.
- `security` (Ubuntu): Gitleaks, `govulncheck` e `npm audit --audit-level=high`.

## Documentação

- [RECOVERY.md](RECOVERY.md): o que fazer quando algo dá errado.
- [AGENTS.md](AGENTS.md): regras para agentes de IA neste repositório.
- [LICENSE](LICENSE): licença MIT do projeto.
- [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md): licenças de terceiros.
