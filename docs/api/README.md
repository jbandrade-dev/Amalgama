# Contrato da API

O motor Go expõe HTTP e WebSocket em `127.0.0.1:4578`. O contrato fica em dois arquivos:

| Arquivo | O que descreve |
| --- | --- |
| `openapi.yaml` | Todas as rotas HTTP de `NewMux()` (`backend/main.go`): parâmetros, corpos, respostas, erros, autenticação e `X-Request-Id`. OpenAPI 3.1. |
| `ws-protocol.schema.json` | As mensagens do `/ws`, nos dois sentidos (`ClientMessage`, `ServerMessage`). JSON Schema 2020-12. Os formatos que também existem na REST (`SessionSnapshot`, `ACPSessionSnapshot`...) são referências a `openapi.yaml`, então há uma definição só. |

O frontend ainda usa tipos escritos à mão em `src/services/ptySocket.ts` e `src/store/**`. Trocar por `src/types/api.generated.ts` é um passo futuro.

## Regenerar os tipos

```
npm run gen:api     # escreve src/types/api.generated.ts
npm run check:api   # gera em memória e falha se o arquivo commitado for diferente
```

Fluxo ao mudar a API: edite `openapi.yaml` e/ou `ws-protocol.schema.json`, rode `npm run gen:api` e commite os três arquivos juntos.

`scripts/gen-api-types.cjs` usa `openapi-typescript` (REST) e `json-schema-to-typescript` (WebSocket). `scripts/api-contract.cjs` carrega os dois arquivos e resolve as referências entre eles.

Nota: o projeto compila com TypeScript 7, que não tem API de programa, e o `openapi-typescript` precisa da 5.x. Por isso há a devDependency `typescript-legacy` (alias de `typescript@5`), usada só pelo gerador, e um `overrides` no `package.json` que silencia o peer dependency.

## Como o CI pega deriva

- Job `web`: `npm run check:api` falha se `api.generated.ts` não bate com os arquivos de `docs/api/`.
- Job `web`: `server/api-contract.test.mjs` sobe o motor real (se `backend/canvas-engine.exe` existir; senão pula), chama um conjunto representativo de rotas e valida status, tipo de conteúdo e corpo contra o `openapi.yaml`, além dos quadros do WebSocket contra o `ws-protocol.schema.json`. O CI web não compila o motor, então esse teste só roda onde o binário foi construído (`node scripts/build-go.cjs`).
- Jobs `go-linux` e `go-windows`: `backend/api_contract_test.go` compara `main.go` com o YAML. Falha, listando o que falta de cada lado, quando uma rota existe só no código ou só no contrato, quando o `x-auth` do YAML difere do `withSecurity`, quando os métodos que o handler trata diferem dos documentados e quando um método não documentado não responde 405.

Limites conhecidos: o teste Go lê as fontes com expressões regulares (rotas de `main.go`, ocorrências de `http.MethodX` no corpo do handler); ele não executa os métodos documentados porque alguns handlers têm efeito colateral (instalar hook, ntfy, cofre). As formas das respostas só são conferidas pelo teste Node.

## Convenções

- `x-auth` em cada caminho: `none`, `ui` (só o token de UI), `agent` (token de UI ou token de agente) ou `gateway` (checado pelo gateway LLM).
- Token: `X-Session-Token` ou `Authorization: Bearer`. Só `/ws` aceita `?token=`.
- Erro de handler: `{"error": texto, "code": "invalid_input|not_found|conflict|upstream_failed|internal"}`.
- `X-Request-Id`: opcional na ida (`^[A-Za-z0-9_-]{8,64}$`), sempre presente na volta.
- Fora do contrato: o frontend estático servido em `/` quando `dist/` existe.

## Inconsistências conhecidas

Achadas ao escrever o contrato; o backend não foi alterado.

**Erros**
1. Falhas de host, origin, `Sec-Fetch-Site`, token (401/403) e método (405) saem como `text/plain` (`http.Error`), não no envelope `{error, code}`.
2. Os 429 de `/api/client-errors`, `/api/hooks/{agent}`, `/api/alerts/ntfy/test` e `/api/vault/test` e o 503 do proxy LLM trazem só `{error}`, sem `code` (e sem `Retry-After`).
3. `409` de `/api/acp/sessions/{id}/permission` responde `{ok:false, reason}`; o código `conflict` e `errConflict` existem, mas nenhum handler os usa.
4. No WebSocket, `error` traz só texto (sem `code`) e `nack` usa `reason`; são três vocabulários de erro (REST, `error`, `nack`).
5. Rota não registrada responde o texto padrão do Go (`404 page not found`).
6. Quase todo erro de leitura/escrita vira 400 `invalid_input`, inclusive falha de disco (`/api/fs/browse`, `/api/fs/file`, worktrees, hooks). Em `/api/windows/{hwnd}/*` toda falha de captura/foco vira 404.
7. Mensagens misturam inglês (`invalid request body`) e português (`nome de backup inválido`).

**Verbos e formatos**
8. Gravar configuração aceita PUT e POST como sinônimos (`/api/boards`, `/api/fs/file`, `/api/alerts/ntfy`, `/api/vault/config`, `/api/git/guard`, `/api/isolation/profiles`). `DELETE /api/isolation/profiles` lê o id da query ou do corpo.
9. As respostas de sucesso não têm um formato único: `{ok:true}`, objeto cru (`GitWorktreeInfo`, configs de ntfy/cofre/guard), ou embrulhado (`{session}`, `{profile}`, `{record}`, `{backup}`, `{grant}`, `{savedState}`).
10. Ações que testam algo (`/api/alerts/ntfy/test`, `/api/vault/test`) e `/api/git/guard/evaluate` respondem sempre 200; o resultado está em `ok` ou `allowed`.
11. Slices vazias do Go viram `null` em vez de `[]`: `drives` (fora do Windows), `mappings` do cofre, `grants` e `auditLog` do guard, `lastLines` de uma sessão recém-criada. Os tipos gerados trazem `| null` nesses campos.
12. `health`, `bootstrap`, `/api/fs/browse` e `/api/git/status` não checam o método (qualquer verbo funciona); o contrato documenta só GET.
13. `DELETE` de recurso inexistente: 200 em `/api/acp/sessions/{id}` (idempotente), 404 em `/api/sessions/ledger/{id}` e `/api/isolation/profiles`.
14. `POST /api/git/guard/approve` com branch vazio concede aprovação para `main` com 200, em vez de recusar.
15. `/api/hooks/status` e `/api/hooks/install` ocupam o mesmo prefixo de `/api/hooks/{agent}` (agente de nome `status` ou `install` é inalcançável), com escopos de auth diferentes (UI x agente).
16. `/api/bootstrap` e `/health` são públicos (`x-auth: none`), mas `token` só aparece com `Sec-Fetch-Site: same-origin`.

**Nomes**
17. Identificadores: `id` (terminal no WS), `sessionId` (eventos ACP), `sourceSessionId` (ledger), `session_id` (corpo do hook, em snake_case porque vem do agente).
18. Tempo: `*At`/`ts` em milissegundos Unix, `*Sec` em segundos, `uptimeMillis` em ms; a unidade só está no nome em alguns.
19. O mesmo `SessionSnapshot` usa `state` (`WORKING`, `RESTING`, `NEEDS_YOU`, `EXITED`) em maiúsculas e `lifecycle` em minúsculas.

**WebSocket**
20. `kill` descarta a sessão na hora e não garante um quadro `exit` depois (o teste observou que não vem). `exit` só chega quando o processo morre sozinho.
21. Quadros inválidos e mensagens com `type` desconhecido são ignorados sem resposta.
