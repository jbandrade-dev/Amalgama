# Teste de carga e linha de base

Mede o motor Go sob N sessões PTY emitindo saída ao mesmo tempo. Ferramentas: `scripts/loadtest.mjs` e `scripts/loadtest-compare.mjs` (Node 22, sem dependência nova).

## Como rodar

1. Suba o motor com pasta de dados descartável e teto de sessões acima do teste (o padrão é 32):

   ```bash
   cd backend && go build -o /tmp/engine . && cd ..
   PTY_PORT=4841 LLM_GATEWAY_PORT=4842 CANVAS_DATA_DIR=$(mktemp -d) CANVAS_MAX_PTY_SESSIONS=64 /tmp/engine &
   ```

2. Rode o teste (50 sessões, 1 MiB/s no total, 30 s):

   ```bash
   node scripts/loadtest.mjs --base http://127.0.0.1:4841 --sessions 50 --rate-kb 1024 --duration 30 \
     --pid $(pgrep -f /tmp/engine | head -1) --label minha-mudanca --out /tmp/novo.json
   ```

   Com `--browser` (precisa de `npx vite build` antes e do Playwright resolvível) a interface é aberta e o FPS é medido durante a janela.
3. Compare com a linha de base: `node scripts/loadtest-compare.mjs docs/perf/baseline-linux.json /tmp/novo.json --tolerance 0.25`. Sai com código 1 se algo piorar além da tolerância.

Opções: `--sessions`, `--rate-kb`, `--duration`, `--warmup`, `--probes`, `--pid`, `--browser`, `--gen-cmd`, `--out`, `--label`. Códigos de saída do teste: 0 ok, 1 erro de preparo, 2 desconexão ou saída de sessão inesperada. Ctrl-C e erros sempre encerram as sessões abertas (`kill` por id); o resultado traz `sessionsAfterCleanup` para conferir.

Linhas de script sugeridas para o `package.json`:

```json
"loadtest": "node scripts/loadtest.mjs",
"loadtest:compare": "node scripts/loadtest-compare.mjs"
```

## Como funciona

- Pega o token em `/api/bootstrap` (com `Sec-Fetch-Site: same-origin`), como a página.
- Usa UMA conexão WebSocket para tudo, como a interface. O motor envia a saída de todas as sessões a todos os clientes, então abrir um WebSocket por sessão multiplicaria o tráfego por N.
- Fase 1: abre as sessões ociosas (3 sondas + N de carga). O limite de criação (10 em rajada, depois 1 por segundo) faz abrir 50 levar cerca de 43 s; isso fica fora da janela medida.
- Fase 2: manda a todas o gerador (`node -e` que escreve a cada 50 ms, com marcador `~S<n>~`), espera `--warmup` e mede por `--duration`.
- Sondas: a cada 500 ms cada uma executa `printf` com um marcador; a latência é do envio até o marcador voltar no stream.

## Métricas

| Campo | Significado |
| --- | --- |
| `throughputKiBps` | Saída recebida na janela, somando as sessões. Fica ~7% acima do alvo porque o PTY troca `\n` por `\r\n`. |
| `lostTicks` | Lacunas na sequência `~S<n>~` por sessão: dados que o gerador emitiu e não chegaram. Deve ser 0. |
| `unexpectedDisconnect` | O WebSocket caiu fora do encerramento. Inclui fila de saída cheia (1024 mensagens), que o motor trata derrubando o cliente. |
| `probeLatencyMs` | Eco de uma sessão ociosa enquanto as outras inundam: p50/p95/p99/máx em ms. É o "digitar enquanto o resto rola". |
| `healthLatencyMs` | `GET /api/health` a cada 1 s: p50/p95/máx; `http429` conta limites de taxa. |
| `engineProcess` | RSS (MB), CPU (% de um núcleo) e fds do motor via `/proc/<pid>` (só Linux, só com `--pid`). |
| `engineReportedHeapMB` | `heapAllocMB` e goroutines que o próprio `/api/health` informa. |
| `sessionCeiling`, `spawnRateLimitHits` | Teto de sessões atingido (`CANVAS_MAX_PTY_SESSIONS`) e quantas recusas "too many terminal spawns" houve. Nada é escondido: se o teto vem antes de N, `sessionsOpened` fica menor. |
| `browser` | FPS médio e p5 (pior 5% dos quadros) por `requestAnimationFrame`, p95 do tempo de quadro. |

## Limites do método

- Linux na nuvem não é Windows/ConPTY: custo de PTY, processos e I/O diferem. Os números daqui só servem para comparar mudanças feitas neste mesmo ambiente. A linha de base real precisa ser gerada no PC do usuário (`--base` no motor de lá; `--pid` não funciona no Windows, então RSS/CPU ficam `null`; veja o Gerenciador de Tarefas). No Windows, passe `--gen-cmd` se `node` não estiver no PATH do shell da sessão.
- A máquina é compartilhada com outros processos; repita 2-3 vezes e use tolerância folgada (padrão 25%, com piso absoluto para valores pequenos).
- O cliente de teste é um processo Node: sob carga ele próprio atrasa o relógio da latência.
- O FPS vem de Chromium headless com 2 terminais renderizados (os da própria página). As 50 sessões de carga chegam ao navegador como tráfego WebSocket, mas não viram terminais desenhados; então o FPS mede o custo de receber/ignorar a saída, não de renderizar 50 xterms.
- As 2 sessões da própria página sobram no motor depois do teste com `--browser` (`sessionsAfterCleanup: 2`); as do teste são encerradas.

## Linha de base (Linux, nuvem)

Parâmetros: 50 sessões de carga + 3 sondas, 1024 KiB/s, 30 s, `CANVAS_MAX_PTY_SESSIONS=64`, motor compilado com `go build` padrão, uma execução de cada. Arquivos: `baseline-linux.json` (sem navegador) e `baseline-linux-browser.json` (com `--browser`).

| Métrica | Sem navegador | Com navegador |
| --- | --- | --- |
| Vazão (KiB/s, alvo 1024) | 1095 | 1098 |
| Eco p50 / p95 / p99 (ms) | 10,9 / 18,7 / 24,7 | 9,5 / 16,5 / 17,9 |
| `/api/health` p95 / máx (ms) | 9,8 / 11,3 | 3,1 / 5,0 |
| RSS máx do motor (MB) | 36 | 36 |
| CPU média do motor (% de 1 núcleo) | 49 | 57 |
| FPS médio / p5 | n/a | 60 / 59,9 |
| Perdas, desconexões | 0, 0 | 0, 0 |

## Achados

- Com o teto padrão de 32 sessões, pedir 40 abre 29 de carga + 3 sondas e relata `sessionCeiling: 32`. Para 50 é preciso `CANVAS_MAX_PTY_SESSIONS` maior.
- O limite de criação (10 + 1/s) responde por WebSocket com erro em texto livre `too many terminal spawns...`, sem código tipado. O teste detecta por regex na mensagem; se o texto mudar, o teste passa a tratar como erro de spawn. Vale um erro tipado também no WebSocket.
- O ceiling também sai como texto livre (`session limit reached (N)`), pelo mesmo motivo.
- Toda saída é difundida para todos os clientes WebSocket. Com um cliente isso é barato (36 MB de RSS a 1 MiB/s), mas cada cliente extra recebe o tráfego de TODAS as sessões e tem fila de 1024 mensagens; um cliente lento é desconectado. Não foi medido com 2+ clientes lentos.
- Nenhum gargalo apareceu neste ambiente: eco p99 abaixo de 25 ms a 1 MiB/s. O custo provável no Windows (ConPTY) não foi medido.
