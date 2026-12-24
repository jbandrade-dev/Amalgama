# Recuperação

Guia para quando o Canvas Infinity dá problema. Cada seção segue: sintoma, causa provável e passos.

Os comandos de Windows usam `cmd` ou PowerShell. Troque `4578` e `4579` pelas portas do seu `PTY_PORT` e `LLM_GATEWAY_PORT`, se você mudou.

## Onde olhar primeiro

Sintoma: algo falhou e você não sabe onde.

Causa provável: o erro está nos logs ou em `/api/health`.

Passos:

1. Abra a pasta de dados: `%APPDATA%\CanvasInfinity` (ou o valor de `CANVAS_DATA_DIR`, se você definiu).
2. Olhe `logs\engine.log`. É JSON, uma linha por evento. Quando passa de 10 MB, o arquivo é renomeado para `engine-<data>.log` e um novo começa. Arquivos rotacionados com mais de 7 dias são apagados ao rotacionar ou ao iniciar.
3. Olhe `logs\audit.jsonl`. Registra eventos de segurança: alteração de configuração do vault e do git guard, e aprovações do git guard. Ele não tem rotação nem limpeza automática; cresce sem limite até você apagá-lo com o app fechado.
4. Veja o estado do motor e do gateway:

```
curl http://127.0.0.1:4578/api/health
```

O JSON tem `status`, `version`, `commit`, `sessions`, `uptimeMillis` e `llmGateway`. Dentro de `llmGateway`: `running`, `unavailable`, `reason`, `restarts`, `lastExitError` e `lastStartAt`.

Observação: o gateway Node também escreve em `engine.log`, em linhas JSON com `"component":"llm-gateway"`. Cada pedido tem um `requestId` igual ao da linha do motor, o que permite seguir um pedido de ponta a ponta.

## O app abre, mas os quadros sumiram ou voltaram vazios

Sintoma: a tela de quadros está vazia, ou voltou a um estado antigo.

Causa provável: o arquivo de estado (`.canvas-infinity-boards.json`, entre outros) foi substituído ou ficou inválido.

Como o app protege os dados:

- Antes de cada gravação que muda o conteúdo, a versão anterior é copiada para `history\` com o nome `<arquivo>.<data-hora>`. São mantidas as 10 cópias mais recentes de cada arquivo (`backend/durablefile.go`, `rotateHistory`).
- Se um JSON inválido é lido, o arquivo é renomeado para `<arquivo>.corrupt-<AAAAMMDD-HHMMSS>` e o app começa com aquele estado vazio (`quarantineFile`, `readOrQuarantine`).
- Gravar uma lista vazia de quadros por cima de quadros salvos é recusado, a menos que a requisição use `allowEmpty=1` (`validateBoardsEnvelope`).

Passos para restaurar um arquivo manualmente:

1. Feche o app por completo, inclusive a janela e o motor em segundo plano.
2. Abra `%APPDATA%\CanvasInfinity\history\`.
3. Escolha a cópia mais recente do arquivo que quer recuperar. Os nomes têm a data e a hora no meio, então a ordem alfabética é a ordem cronológica.
4. Copie essa cópia para `%APPDATA%\CanvasInfinity\`, com o nome original do arquivo (sem o sufixo de data), substituindo o arquivo atual. Se quiser guardar o atual, renomeie-o antes.
5. Abra o app e confira os quadros.

Para um arquivo `.corrupt-*`: se você quer o conteúdo dele, copie-o para o nome original com o app fechado, depois abra o app. Se o JSON estiver com erro de sintaxe, o app vai colocá-lo em quarentena de novo.

## Restaurar um backup

Sintoma: você quer voltar a um estado anterior dos dados.

Onde ficam: `<pasta de dados>\backups\` (por padrão `%APPDATA%\CanvasInfinity\backups`), arquivos `canvas-backup-<AAAAMMDD-HHMMSS>.zip`. O app cria um backup automático por dia e mantém 14 dias, sempre guardando os 3 mais recentes (`CANVAS_BACKUP_RETENTION_DAYS` muda o prazo). Backups `-safety` são criados antes de cada restauração.

Aviso: o zip inclui o arquivo de configuração do LLM e o do cofre, que podem conter chaves. Não compartilhe o zip.

Pela interface:

1. Abra Mission Control, aba Dados.
2. Clique em Restaurar no backup desejado e confirme em "Agendar restauração". Um backup de segurança do estado atual é criado.
3. Feche e abra o Canvas Infinity. A restauração é aplicada na inicialização; o que você mudar até lá será perdido. Antes de reiniciar, "Cancelar restauração" desfaz o agendamento.

Manualmente: com o app fechado, extraia o zip de `backups\` por cima da pasta de dados (mantendo as subpastas, como `history\`) e abra o app.

## Exportar e importar quadros

Em Mission Control, aba Dados: "Exportar quadros (JSON)" baixa só os quadros. "Importar quadros (JSON)" substitui os quadros atuais pelo arquivo (até 2 MB) e recarrega a página sozinha. Crie um backup antes de importar.

## O motor caiu ou foi reiniciado e os terminais ficaram vazios

Sintoma: depois de uma queda, reinício do motor ou do app, os terminais voltam sem o texto que tinham.

Causa provável: os processos do terminal morrem junto com o motor. O texto, porém, é gravado em `sessions\<id>.log` (metadados em `<id>.json`) na pasta de dados, em lotes a cada 0,3 s.

Passos:

1. Reabra o app (ou recarregue a página). Cada terminal que tinha histórico mostra o texto salvo e, em amarelo, `[Canvas] O motor foi reiniciado; histórico recuperado. Os processos que rodavam aqui foram encerrados.` Os programas que rodavam não voltam: abra-os de novo.
2. Se o terminal estava ligado a um agente com registro no ledger de sessões (checkpoint), aparece também `[Canvas] Para retomar o agente: <comando>`. Para o Claude Code o comando termina com `--continue`; para os demais é o comando de partida original.
3. A página pega um token novo sozinha (`/api/bootstrap`) ao reconectar; nada de token é gravado em disco.

Limites e privacidade:

- Numa queda brusca (`kill -9`, falta de energia) podem faltar até cerca de 0,3 s de saída. No encerramento normal, tudo é gravado.
- Cada terminal guarda no máximo 1 MiB (o mais recente; o corte é feito em quebra de linha). Ao reabrir, a tela recebe os últimos 256 KiB.
- Fechar o terminal (Kill) e "reiniciar" o terminal (forceRestart) apagam o histórico dele. Um shell que termina sozinho (`exit`) também. Ao iniciar, o motor apaga históricos sem uso há mais de 7 dias e, se a pasta passar de 200 MiB, os mais antigos.
- A saída fica em texto puro no disco e pode conter segredos que apareceram no terminal. `sessions\` não entra nos backups. Para desligar, defina `CANVAS_SESSION_HISTORY=off` e reinicie o motor: nada é gravado e o que já existia em `sessions\` é apagado.

## O gateway de LLM não responde

Sintoma: chamadas a `/api/llm/` ou `/v1/` falham com 503 ("LLM gateway service unavailable").

Causa provável: o gateway caiu, ainda não subiu, ou não encontrou o Node.

Política de reinício (`backend/gateway_supervisor.go`): quando o gateway sai, o motor espera 1 segundo e reinicia. A espera dobra a cada queda, até no máximo 30 segundos. A espera volta a 1 segundo se o gateway ficou no ar por pelo menos 60 segundos.

Se o gateway não existe, o motor não tenta de novo: isso aparece em `/api/health` como `unavailable` com o motivo, que pode ser "server/llm-gateway.mjs not found" ou "node executable not found in PATH".

Passos:

1. Rode `curl http://127.0.0.1:4578/api/health` e veja o bloco `llmGateway`.
   - `running: true`: o gateway está no ar. Se as chamadas ainda falham, veja o `lastExitError` e o `restarts`.
   - `unavailable: true`: leia o `reason`. Se for "node executable not found in PATH", instale o Node ou ponha o `node` no PATH do ambiente que inicia o app.
2. Veja se a porta do gateway está ocupada por outro processo:

```
netstat -ano | findstr :4579
```

   Se aparecer um processo que não é o app, feche-o ou mude `LLM_GATEWAY_PORT`.
3. Se `running` for `false` e `restarts` subir sem parar, veja a mensagem de saída do gateway no console do motor.

## "Limite de sessões atingido" ou erro 429

Sintoma: ao abrir um terminal aparece "session limit reached (N)"; ao abrir um agente, "ACP session limit reached (N)"; ou uma ação retorna 429.

Causa provável: os tetos estão em `backend/limits.go` e `backend/ratelimit.go`.

Tetos padrão, de `backend/limits.go`:

- Terminais (PTY) simultâneos: 32. Variável `CANVAS_MAX_PTY_SESSIONS`.
- Sessões de agente (ACP) simultâneas: 8. Variável `CANVAS_MAX_ACP_SESSIONS`.
- Criação de terminais novos pelo WebSocket: 10 a cada 10 segundos (reinício de um terminal existente não conta).
- Eventos de hook por sessão: 50 por segundo (retorna 429 "hook event rate limit exceeded").
- Notificações ntfy e teste do vault: 5 por minuto (retorna 429 "too many requests; try again in a minute").
- Relatórios de erro do cliente: também limitados (retorna 429 "rate limited").

Passos:

1. Feche terminais ou sessões de agente que não usa mais.
2. Se você precisa de mais, defina a variável antes de iniciar o app e reinicie. Exemplo no PowerShell, para a sessão atual:

```
$env:CANVAS_MAX_PTY_SESSIONS = "48"
```

   Ou defina a variável nas configurações do seu usuário do Windows, para que valha em todo início.
3. Os limites de criação de terminais e de hooks não têm variável: se estourarem com frequência, isso é um problema de uso ou de script, não de configuração.

## Orçamento de LLM estourado

Sintoma: chamadas ao LLM recebem 429 com a mensagem "Session budget exceeded (<dimensão>: usado/limite). Retry in Ns."

Causa provável: o orçamento por sessão está ligado e uma das três dimensões chegou ao limite: requisições por minuto, tokens por hora ou tokens por dia (`server/llm-budget.mjs`).

Como ver e mudar:

1. Pelo LLM Control Center, na seção de orçamento, veja os valores atuais e o consumo.
2. Pela API local, leia a configuração:

```
curl http://127.0.0.1:4578/api/llm/budget
```

   Se o campo `enabled` estiver `false`, o orçamento não está bloqueando nada.
3. Para mudar, envie um `PUT` (ou `POST`) com os campos que quer alterar: `enabled`, `requestsPerMinute`, `tokensPerHour` e `tokensPerDay`. Um valor `null` remove o limite daquela dimensão. Valores precisam ser números positivos ou `null`. Exemplo:

```
curl -X PUT http://127.0.0.1:4578/api/llm/budget -H "Content-Type: application/json" -d "{\"enabled\":true,\"tokensPerDay\":null}"
```

   Se a chamada for recusada, use a seção de orçamento do LLM Control Center.

Padrão da instalação: `enabled: false`, sem limites.

## Porta 4578 ocupada ou o motor não sobe

Sintoma: o app abre e não carrega, ou o log mostra "Fatal error" ao escutar.

Causa provável: outro processo usa a porta `4578` (ou a porta que você definiu em `PTY_PORT`), ou um valor inválido em `PTY_HOST` impede o início.

Passos:

1. Veja quem está usando a porta:

```
netstat -ano | findstr :4578
```

2. Feche o processo que não é o app (pelo Gerenciador de Tarefas, usando o PID da última coluna), ou mude `PTY_PORT` e reinicie.
3. Se a mensagem fala de `PTY_HOST` e "not a loopback address", use `127.0.0.1` ou `localhost`. Só defina `CANVAS_ALLOW_REMOTE=1` se você sabe por que precisa expor o motor, porque isso deixa a API acessível fora da máquina.
4. Se o motor sobe e a janela não abre, confira `logs\engine.log`.

## Trocar de máquina ou reinstalar

Sintoma: você vai usar o app em outro PC, ou reinstalou o Windows ou o app e os quadros sumiram.

Causa provável: os dados ficam fora da instalação, na pasta de dados.

Passos:

1. Feche o app por completo.
2. Copie a pasta inteira `%APPDATA%\CanvasInfinity` (ou a pasta indicada por `CANVAS_DATA_DIR`) para o mesmo caminho no novo PC ou na instalação nova. Copie tudo: arquivos `.canvas-infinity-*.json`, `history\`, `logs\` e qualquer `.corrupt-*`.
3. Abra o app. Confira os quadros e as configurações do LLM.

Observação: arquivos de estado antigos que estavam na pasta do projeto são copiados para a pasta de dados na primeira inicialização, se a pasta de dados ainda não os tiver. Eles não são apagados do projeto.

## Segredos não abrem (token sumiu depois de restaurar ou trocar de máquina)

Sintoma: o app sobe, mas o token do OpenBao, o token do ntfy ou a chave de um provedor de LLM aparecem vazios. O `engine.log` mostra `[secrets] ... unreadable` ou `master key unavailable`.

Causa provável: os segredos ficam cifrados (`enc:v1:`) com a chave mestra de `.canvas-infinity-keyring`. No Windows essa chave é protegida com DPAPI, então só abre com o mesmo usuário do Windows na mesma máquina. Um backup restaurado em outro PC ou outro usuário traz os arquivos, mas não consegue abrir os segredos.

Passos:

1. Feche o app por completo.
2. Se o keyring original (do mesmo usuário) ainda existe, copie `.canvas-infinity-keyring` junto com os arquivos `.canvas-infinity-*.json` para a pasta de dados e abra o app.
3. Se não existe ou não abre (outra máquina, outro usuário): apague `.canvas-infinity-keyring` da pasta de dados. O motor cria uma chave nova na próxima abertura.
4. Cadastre de novo o token do OpenBao, o token do ntfy e as chaves dos provedores de LLM.

O motor sobe mesmo sem abrir os segredos: ele os trata como ausentes e não apaga nem reescreve os arquivos. Enquanto a chave não abrir, salvar um token falha com erro em vez de gravar em texto puro.

## A sessão isolada (Docker) não abre

Sintoma: o terminal de um perfil Docker mostra erro e não abre. O app não roda esse terminal no host de propósito.

Causa provável: Docker ausente ou parado, imagem não baixada, ou pasta de trabalho recusada (raiz, home, pasta de dados).

Passos:

1. Rode `docker version`. Se falhar, abra o Docker Desktop (Windows) e espere ele ficar pronto.
2. Se o erro cita a imagem, rode `docker pull <imagem>` com o nome mostrado no erro.
3. Se o erro cita a montagem, abra o card em uma pasta de projeto própria, não na home nem na pasta de dados.
4. Contêineres que sobraram: `docker ps --filter name=canvas-` e `docker kill <nome>`.

O que o isolamento garante e o que não garante está em `README.md`, seção "Isolamento por Docker".
