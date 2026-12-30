<img src="public/img/logo-trampuu.png" alt="Trampuu" width="180">

# Trampuu — marketplace de serviços domésticos

Conecta clientes a prestadores de serviço doméstico (pedreiro, eletricista, encanador, diarista…) com verificação de identidade dos profissionais, chat interno, pagamento via PIX retido na plataforma até a aprovação do cliente, e avaliações.

**Stack:** Node.js 22+ · Express · EJS · Bootstrap 5 + Bootstrap Icons · SQLite nativo (`node:sqlite`) · Multer (uploads)

## Índice

- [Rodar no seu computador](#rodar-no-seu-computador)
- [Configuração (`.env`)](#configuração-env)
- [Deploy A: Docker + ngrok](#deploy-a-docker--ngrok)
- [Deploy B: servidor próprio com domínio](#deploy-b-servidor-próprio-com-domínio)
- [Depois do primeiro deploy](#depois-do-primeiro-deploy)
- [Manutenção](#manutenção): [atualizar](#atualizar) · [backup](#backup) · [restaurar](#restaurar) · [voltar versão](#voltar-para-a-versão-anterior) · [rotina](#rotina-recomendada)
- [Problemas comuns](#problemas-comuns)
- [Como o sistema funciona](#fluxos-implementados)

## Rodar no seu computador

Requisitos: Git e **Node.js 22.13 ou mais novo** (`node -v`).

```bash
git clone https://github.com/4dryanoBr21/trampuu.git
cd trampuu
npm ci
cp .env.example .env && chmod 600 .env
sed -i "s/^SESSION_SECRET=.*/SESSION_SECRET=$(openssl rand -hex 48)/" .env
npm run create-admin -- voce@exemplo.com "Seu Nome"   # mostra a senha uma única vez
npm start                                             # http://localhost:3000
```

| Comando | O que faz |
|---|---|
| `npm start` | Inicia o site (`Ctrl+C` para) |
| `npm run dev` | Inicia e recarrega quando o código muda |
| `npm run share` | Inicia e abre um link público pelo ngrok (exige `NGROK_AUTHTOKEN`) |
| `npm test` | Roda os testes com banco temporário, sem tocar nos seus dados |

## Configuração (`.env`)

| Variável | Obrigatória | Para que serve |
|---|---|---|
| `SESSION_SECRET` | Sim, em produção | Assina o login. Se mudar, todos precisam entrar de novo |
| `NGROK_AUTHTOKEN` | No Deploy A e no `npm run share` | [Token da sua conta ngrok](https://dashboard.ngrok.com/get-started/your-authtoken) |
| `NGROK_DOMAIN` | Não | Domínio fixo do ngrok. Sem ele, o endereço pode mudar |
| `APP_NAME` | Não | Nome exibido (padrão `Trampuu`) |
| `LOCAL_PORT` | Não | Porta local no Docker (padrão `3000`) |
| `PORT`, `HOST` | Não | Porta e endereço sem Docker (padrão `3000` e `127.0.0.1`) |
| `DATA_DIR`, `UPLOADS_DIR`, `DB_FILE` | Não | Onde ficam banco e arquivos, sem Docker (padrão `data/` e `uploads/`) |
| `REGISTER_LIMIT` | Não | Cadastros por IP a cada 15 min, sem Docker (padrão `10`) |

> [!WARNING]
> O `.env`, o banco e a pasta `uploads/` têm segredos, CPFs, selfies e documentos. Eles já estão no `.gitignore`: nunca os envie para o GitHub.

## Deploy A: Docker + ngrok

O caminho mais simples: não exige domínio, IP fixo nem abrir portas. O computador precisa ficar ligado.

**1. Instale o Docker** (Linux) e saia e entre de novo na sua conta:

```bash
curl -fsSL https://get.docker.com | sudo sh
sudo usermod -aG docker $USER
```

**2. Baixe e configure:**

```bash
git clone https://github.com/4dryanoBr21/trampuu.git
cd trampuu
cp .env.example .env && chmod 600 .env
sed -i "s/^SESSION_SECRET=.*/SESSION_SECRET=$(openssl rand -hex 48)/" .env
nano .env        # preencha NGROK_AUTHTOKEN e, se tiver, NGROK_DOMAIN
```

**3. Suba e crie o administrador:**

```bash
docker compose up -d --build
docker compose ps                        # "app" deve aparecer como healthy
docker compose logs ngrok | grep url=    # endereço público
docker compose exec app npm run create-admin -- voce@exemplo.com "Seu Nome"
```

O site também abre em http://localhost:3000 e o painel do ngrok em http://localhost:4040. Os containers voltam sozinhos quando o computador reinicia, desde que o Docker inicie com o sistema (`sudo systemctl enable docker`).

| Comando | O que faz |
|---|---|
| `docker compose ps` | Mostra o estado |
| `docker compose logs -f app` | Acompanha os logs |
| `docker compose restart app` | Reinicia o site |
| `docker compose up -d` | Aplica mudanças no `.env` |
| `docker compose down` | Para tudo e mantém os dados |

> [!CAUTION]
> `docker compose down -v` **apaga o banco e todos os arquivos enviados**.

## Deploy B: servidor próprio com domínio

Para um servidor (VPS) Debian ou Ubuntu, com HTTPS automático pelo Caddy. Aponte antes o DNS do domínio (registro `A`) para o IP do servidor e libere as portas 80 e 443. Troque `seudominio.com.br` pelo seu.

**1. Instale Node 22, Git e Caddy:**

```bash
sudo apt update && sudo apt install -y curl git openssl caddy
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs
```

**2. Baixe o projeto com um usuário só para ele:**

```bash
sudo useradd --system --create-home --home-dir /opt/trampuu --shell /bin/bash trampuu
sudo chmod 750 /opt/trampuu
sudo -iu trampuu
```

Agora, como usuário `trampuu`:

```bash
git clone https://github.com/4dryanoBr21/trampuu.git app
cd app
npm ci --omit=dev
cp .env.example .env && chmod 600 .env
sed -i "s/^SESSION_SECRET=.*/SESSION_SECRET=$(openssl rand -hex 48)/" .env
echo "NODE_ENV=production" >> .env
npm run create-admin -- voce@exemplo.com "Seu Nome"
exit
```

**3. Crie o serviço**, que inicia com o servidor e reinicia se cair:

```bash
sudo tee /etc/systemd/system/trampuu.service > /dev/null <<'EOF'
[Unit]
Description=Trampuu
After=network-online.target
Wants=network-online.target

[Service]
User=trampuu
WorkingDirectory=/opt/trampuu/app
EnvironmentFile=/opt/trampuu/app/.env
ExecStart=/usr/bin/node --disable-warning=ExperimentalWarning server.js
Restart=always
RestartSec=3
UMask=0077
NoNewPrivileges=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
EOF
sudo systemctl daemon-reload
sudo systemctl enable --now trampuu
```

**4. Ligue o domínio.** Este comando substitui a configuração atual do Caddy. Se ele já serve outro site, edite o arquivo e só acrescente o bloco:

```bash
sudo tee /etc/caddy/Caddyfile > /dev/null <<'EOF'
seudominio.com.br {
    reverse_proxy 127.0.0.1:3000
}
EOF
sudo systemctl reload caddy
curl -I https://seudominio.com.br      # deve responder 200
```

Mantenha `HOST` sem definir: assim o Node só responde ao Caddy, e não direto à internet.

| Comando | O que faz |
|---|---|
| `sudo systemctl status trampuu` | Mostra o estado |
| `sudo journalctl -u trampuu -f` | Acompanha os logs |
| `sudo systemctl restart trampuu` | Reinicia e aplica mudanças no `.env` |
| `sudo systemctl stop trampuu` | Para o site |

> [!NOTE]
> O banco é SQLite. Rode **uma única cópia** do sistema por banco, em disco local. Hospedagens que apagam o disco a cada deploy não servem.

## Depois do primeiro deploy

1. Entre em `/entrar` com o administrador criado.
2. Cadastre a chave PIX da plataforma em `/admin/pix` e confira o QR Code. Sem ela, os clientes não conseguem pagar.
3. Faça um chamado de teste com um valor baixo, do pedido ao repasse.
4. Configure o [backup](#backup) antes de receber usuários reais.

**Perdeu a senha do administrador?** Gere outra:

```bash
docker compose exec app npm run create-admin -- voce@exemplo.com --reset   # Deploy A
npm run create-admin -- voce@exemplo.com --reset                           # Deploy B, como usuário trampuu, em ~/app
```

O `--reset` transforma em administrador qualquer conta com esse e-mail. Confira antes de rodar.

> [!IMPORTANT]
> O `create-admin` não lê o `.env`. Se você mudou `DATA_DIR` ou `DB_FILE`, informe na hora: `DATA_DIR=/caminho npm run create-admin -- ...`

## Manutenção

### Atualizar

Faça um [backup](#backup) antes. O banco é migrado sozinho quando o sistema inicia.

**Deploy A:**

```bash
cd trampuu
git log -1 --format=%h          # anote: é a versão para onde voltar
git pull --ff-only
docker compose up -d --build
docker compose ps
```

**Deploy B:**

```bash
sudo -iu trampuu bash -c 'cd app && git log -1 --format=%h && git pull --ff-only && npm ci --omit=dev'
sudo systemctl restart trampuu
sudo systemctl status trampuu --no-pager
```

### Backup

São duas partes: o **banco** e os **arquivos enviados**. Não copie o `trampuu.db` direto com o site ligado, porque a cópia pode sair incompleta. Os comandos abaixo funcionam sem parar o site.

**Deploy A:** salve como `~/backup-trampuu.sh`, ajustando o caminho do `cd`:

```bash
#!/bin/bash
set -euo pipefail
umask 077
cd "$HOME/trampuu"
DEST="$HOME/backups"; D=$(date +%F-%H%M%S)
mkdir -p "$DEST"
docker compose exec -T app rm -f /tmp/backup.db
docker compose exec -T app node -e "new (require('node:sqlite').DatabaseSync)('data/trampuu.db').exec(\"VACUUM INTO '/tmp/backup.db'\")"
docker compose exec -T app cat /tmp/backup.db > "$DEST/banco-$D.db"
docker compose exec -T app rm -f /tmp/backup.db
docker compose exec -T app tar czf - uploads > "$DEST/uploads-$D.tgz"
find "$DEST" -type f \( -name 'banco-*.db' -o -name 'uploads-*.tgz' \) -mtime +14 -delete
echo "Backup $D pronto em $DEST"
```

**Deploy B:** como usuário `trampuu` (`sudo -iu trampuu`), salve como `~/backup-trampuu.sh`:

```bash
#!/bin/bash
set -euo pipefail
umask 077
cd "$HOME/app"
DEST="$HOME/backups"; D=$(date +%F-%H%M%S)
mkdir -p "$DEST"
node -e "new (require('node:sqlite').DatabaseSync)('data/trampuu.db').exec(\"VACUUM INTO '$DEST/banco-$D.db'\")"
tar czf "$DEST/uploads-$D.tgz" uploads
find "$DEST" -type f \( -name 'banco-*.db' -o -name 'uploads-*.tgz' \) -mtime +14 -delete
echo "Backup $D pronto em $DEST"
```

Teste uma vez e agende para toda madrugada, às 3h:

```bash
chmod +x ~/backup-trampuu.sh && ~/backup-trampuu.sh
(crontab -l 2>/dev/null; echo '0 3 * * * $HOME/backup-trampuu.sh >> $HOME/backup.log 2>&1') | crontab -
```

O script guarda 14 dias. Copie também para **outro lugar** (outro computador ou nuvem privada e criptografada), porque um backup no mesmo disco se perde junto com ele. Guarde uma cópia do `.env` em um gerenciador de senhas.

### Restaurar

> [!CAUTION]
> Restaurar substitui o banco atual. O que entrou depois do backup se perde. Faça um backup do estado atual antes.

Troque `DATA` pela data do backup escolhido (`ls ~/backups`).

**Deploy A:**

```bash
cd trampuu
docker compose stop app
docker compose run --rm --no-deps -T app sh -c 'rm -f data/trampuu.db-wal data/trampuu.db-shm; cat > data/trampuu.db' < ~/backups/banco-DATA.db
docker compose run --rm --no-deps -T app tar xzf - < ~/backups/uploads-DATA.tgz
docker compose up -d
```

**Deploy B:**

```bash
sudo systemctl stop trampuu
sudo -iu trampuu
cd app
rm -f data/trampuu.db-wal data/trampuu.db-shm
cp ~/backups/banco-DATA.db data/trampuu.db
tar xzf ~/backups/uploads-DATA.tgz
exit
sudo systemctl start trampuu
```

### Voltar para a versão anterior

Use o código anotado antes de atualizar no lugar de `CODIGO`:

```bash
# Deploy A
git checkout CODIGO && docker compose up -d --build

# Deploy B
sudo -iu trampuu bash -c 'cd app && git checkout CODIGO && npm ci --omit=dev'
sudo systemctl restart trampuu
```

Se a atualização mudou o banco, [restaure](#restaurar) também o backup feito antes dela. Para voltar a receber atualizações: `git checkout main`.

### Rotina recomendada

| Quando | O que fazer |
|---|---|
| Todo dia | Em `/admin`, analisar documentos. Em `/admin/pagamentos`, conferir os PIX **no extrato do banco** e fazer os repasses liberados |
| Toda semana | Ver se há backup recente (`ls -lh ~/backups`), espaço em disco (`df -h`) e erros nos logs |
| Todo mês | Atualizar o sistema operacional, rodar `npm audit --omit=dev` no projeto e testar a restauração de um backup em outra pasta |

No Deploy A, atualize também as imagens do Node e do ngrok e limpe as antigas:

```bash
docker compose build --pull && docker compose pull ngrok && docker compose up -d
docker image prune -f
```

## Problemas comuns

| Sintoma | Solução |
|---|---|
| `Defina SESSION_SECRET no .env` ou `Defina NGROK_AUTHTOKEN no .env` | Preencha a variável no `.env` e suba de novo |
| `EADDRINUSE` | A porta 3000 está ocupada. Veja por quem com `ss -ltnp \| grep 3000`, ou mude `PORT` (no Docker, `LOCAL_PORT`) |
| `No such built-in module: node:sqlite` | Node antigo. Instale a versão 22.13 ou mais nova |
| Sem link público no Docker | Veja `docker compose logs ngrok`. Costuma ser token errado ou domínio de outra conta |
| "Requisição bloqueada" ao enviar formulários | O proxy está trocando o cabeçalho `Host`. O Caddy já o mantém. No Nginx, use `proxy_set_header Host $host;` e `proxy_set_header X-Forwarded-Proto $scheme;` |
| Todos são deslogados ao reiniciar | `SESSION_SECRET` está vazio ou mudou |
| Cliente não consegue pagar | Cadastre a chave em `/admin/pix` |
| Profissional não aparece na busca | A verificação dele ainda não foi aprovada em `/admin` |
| Erro 502 no domínio | O site está parado. Veja `sudo journalctl -u trampuu -n 50` |

Para checar se o banco está íntegro, a resposta deve ser `ok`:

```bash
node -e "console.log(new (require('node:sqlite').DatabaseSync)('data/trampuu.db').prepare('PRAGMA integrity_check').get().integrity_check)"
```

No Docker, coloque `docker compose exec app` antes do comando.

## Fluxos implementados

**Cliente**
1. Busca por texto, categoria, bairro, nota mínima e ordenação (`/buscar`).
2. Perfil do prestador com portfólio antes/depois, distribuição de notas e avaliações (`/prestador/:id`).
3. Cadastro só com nome, e-mail e senha — já pode contatar profissionais (sem documentos, telefone ou endereço obrigatórios).
4. Abre um chamado com descrição + fotos/vídeos e negocia pelo chat (mensagens, anexos, polling a cada 3 s).
5. Se quiser, cadastra o endereço no perfil e compartilha a localização exata (com GPS opcional e mapa).
6. Pergunta o valor pelo chat; quando o profissional informa o valor, vê **serviço + 5% de taxa da plataforma = total** e aceita ou recusa.
7. Paga o total via PIX (QR Code / Copia e Cola com identificador `SERV00000123`) e envia o comprovante. O valor fica **retido na plataforma**.
8. Acompanha o andamento; após o prestador finalizar, inspeciona a foto e clica em **Aprovar serviço** (ou pede ajustes).
9. Clica em **Liberar pagamento** para o valor ir ao profissional e avalia com 1–5 estrelas.

**Prestador**
1. Cadastro com documentos, foto, áreas de atuação, bairros atendidos e portfólio. Só aparece nas buscas após aprovação.
2. Cadastra a **chave PIX de recebimento** em `/conta/pix` (CPF, CNPJ, e-mail, telefone ou aleatória + titular; a troca exige senha e fica travada durante um repasse).
3. Recebe notificação de novo cliente interessado (sino com contador).
4. Conversa e **informa o valor do serviço** (só com chave PIX cadastrada). Recebe o valor integral; a taxa é paga pelo cliente.
5. É avisado quando o pagamento é confirmado e só então inicia; **atualiza o andamento** (agendado, a caminho, em execução, aguardando material) com observação e fotos.
6. **Marcar Serviço como Concluído** exige foto do resultado.
7. Recebe o repasse na chave PIX após o cliente liberar, e a avaliação.

**Pagamento por serviço com custódia (PIX)** — taxa da plataforma de 5% sobre o valor do serviço, paga pelo cliente
- O admin configura a chave PIX da plataforma (que recebe os pagamentos) em `/admin/pix`, com QR Code de pré-visualização.
- Estados do pagamento: aguardando pagamento → comprovante em análise → **retido** → liberado pelo cliente → **repassado** ao profissional (ou recusado / estornado / cancelado).
- Em `/admin/pagamentos` o admin confirma ou recusa o recebimento, vê os pagamentos liberados com a chave PIX do profissional (registrada no momento da liberação), faz a transferência e marca como repassado (com comprovante opcional). Em caso de disputa, pode liberar ao profissional ou estornar ao cliente, sempre com motivo registrado.
- Valores e taxa são sempre calculados no servidor. As transferências são feitas manualmente pelo admin no app do banco (não há integração com um PSP).
- Comprovantes ficam em `uploads/private`: o do cliente é visível para ele e o admin; o do repasse, para o profissional e o admin.
- A antiga taxa de inscrição foi removida (bancos antigos são migrados automaticamente na inicialização).

**Exclusão de conta** (`/conta/excluir`, link no fim de "Meu perfil"): exige senha + digitar EXCLUIR. Apaga dados pessoais, documentos, foto, portfólio e mídias enviadas no chat; encerra negociações abertas avisando a outra parte; mantém chamados concluídos e avaliações como "Usuário removido". Fica bloqueada enquanto houver serviço em andamento/aguardando confirmação ou pagamento em análise/retido, e para o último administrador. Registros de pagamento são mantidos.

**Suporte a usuários** (`/admin/usuarios`): busca por nome, e-mail, telefone, CPF ou ID; ficha de cada usuário com edição de dados pessoais, endereço, foto, áreas/bairros (prestador) e status da verificação; geração de senha temporária (exibida uma única vez, encerra as sessões do usuário); chave PIX e pagamentos do usuário; e exclusão da conta (exige a senha do admin + digitar o e-mail do usuário; se houver chamados em andamento, o admin pode encerrá-los avisando a outra parte). Todas as ações administrativas ficam registradas no **histórico de suporte** da ficha. O admin não exclui a própria conta por ali nem o último administrador.

**Admin** (`/admin`): métricas e análise/aprovação/recusa de documentos com motivo.

## Segurança
- Cada usuário troca a senha em **menu do usuário → Alterar senha** (`/conta/senha`; admins exigem 12+ caracteres).
- Senhas com bcrypt; sessão `httpOnly` + `SameSite=lax` (bloqueia POST de outros sites).
- Documentos e mídias do chat ficam em `uploads/private` e só são servidos a participantes/dono/admin.
- Validação de CPF (dígitos verificadores) e CPF único por conta.
- Uploads com tipo e tamanho limitados; nomes aleatórios.
- Todas as transições do chamado são validadas no servidor (quem pode fazer o quê em cada status).
- Uploads conferidos pelo conteúdo real (assinatura do arquivo), não só pelo tipo informado pelo navegador; arquivos de usuários servidos com CSP `sandbox`.
- CSP sem scripts inline, verificação de origem em todo POST (CSRF), HSTS quando acessado pelo túnel HTTPS.
- Limite de tentativas de login (por e-mail e por IP) e de cadastros por IP; o IP real vem do ngrok e não pode ser forjado de fora.
- Sem Docker, o servidor escuta só em `127.0.0.1`: o único acesso externo é o túnel ngrok.
- `npm test` roda a suíte de segurança/integridade (`test/security.test.js`): permissões, IDOR, máquina de estados, uploads, XSS, CSRF, exclusão de conta etc.

## Estrutura
```
server.js            app Express
db.js                esquema SQLite e helpers
lib/helpers.js       auth, uploads, validações, formatação
lib/session-store.js sessões persistidas no SQLite
routes/              public, auth, account, jobs (chat), notifications, files, admin
views/               templates EJS (Bootstrap 5)
public/              CSS e JS do front
scripts/create-admin.js  cria/redefine administrador com senha forte
test/                testes automatizados de segurança e integridade
```
