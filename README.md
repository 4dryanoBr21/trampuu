# Trampuu — marketplace de serviços domésticos

Conecta clientes a prestadores de serviço doméstico (pedreiro, eletricista, encanador, diarista…) com verificação de identidade dos profissionais, chat interno, pagamento via PIX retido na plataforma até a aprovação do cliente, e avaliações.

**Stack:** Node.js 22+ · Express · EJS · Bootstrap 5 + Bootstrap Icons · SQLite nativo (`node:sqlite`) · Multer (uploads)

## Rodando com Docker + ngrok (recomendado)

Pré-requisito: preencher o `.env` (modelo em `.env.example`) com `SESSION_SECRET` e `NGROK_AUTHTOKEN`.

```bash
docker compose up -d --build        # sobe o app + túnel ngrok
docker compose logs ngrok | grep url=   # mostra o endereço público
docker compose ps                   # status
docker compose logs -f app          # logs da aplicação
docker compose restart              # reinicia
docker compose down                 # para (os dados ficam nos volumes)
docker compose down -v              # para e APAGA banco e uploads
docker compose exec app npm run create-admin -- email@dominio.com "Nome"           # cria admin (senha forte gerada)
docker compose exec app npm run create-admin -- email@dominio.com --reset         # gera nova senha para o admin
```

- Local: http://localhost:3000 · Painel do ngrok (status e URL): http://localhost:4040 — a captura de requisições fica desligada para que senhas e cookies não fiquem gravados no inspetor.
- O banco começa vazio (só com as categorias padrão). Crie o primeiro admin com o comando `create-admin` acima.
- Banco e uploads ficam nos volumes `trampuu_trampuu-data` e `trampuu_trampuu-uploads`.
- `NGROK_DOMAIN` (opcional) fixa o endereço público com seu domínio gratuito do ngrok.
- No container o app roda com `NODE_ENV=production`.

## Rodando sem Docker

```bash
npm install
npm run create-admin -- email@dominio.com "Nome"   # primeiro administrador
npm start        # http://localhost:3000   (ou: npm run dev, com recarga automática)
npm run share    # igual ao start + túnel ngrok (exige NGROK_AUTHTOKEN no .env); o endereço público aparece no terminal
npm test         # testes automatizados de segurança e integridade (banco e uploads temporários)
```

Sem Docker o servidor escuta apenas em `127.0.0.1` (o acesso externo passa só pelo ngrok); use `HOST=0.0.0.0` para liberar a rede local.

Cada usuário pode trocar a senha em **menu do usuário → Alterar senha** (`/conta/senha`; admins exigem 12+ caracteres).

Variáveis de ambiente opcionais: `PORT`, `HOST` (padrão `127.0.0.1`), `SESSION_SECRET` (defina sempre que expuser pelo ngrok), `APP_NAME`, `NGROK_DOMAIN`, `DATA_DIR` (pasta do banco, padrão `data/`), `UPLOADS_DIR` (pasta dos uploads, padrão `uploads/`), `DB_FILE` (caminho completo do banco, tem prioridade sobre `DATA_DIR`).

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
