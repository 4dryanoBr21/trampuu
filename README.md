# Trampuu — marketplace de serviços domésticos

Conecta clientes a prestadores de serviço doméstico (pedreiro, eletricista, encanador, diarista…) com verificação de identidade, chat interno, propostas, confirmação de conclusão e avaliações.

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

- Local: http://localhost:3000 · Painel do ngrok (requisições, URL): http://localhost:4040
- O banco começa vazio (só com as categorias padrão). Crie o primeiro admin com o comando `create-admin` acima.
- Banco e uploads ficam nos volumes `trampuu_trampuu-data` e `trampuu_trampuu-uploads`.
- `NGROK_DOMAIN` (opcional) fixa o endereço público com seu domínio gratuito do ngrok.
- No container o app roda com `NODE_ENV=production`.

## Deploy no Render (via GitHub)

O repositório já tem um Blueprint (`render.yaml`) com tudo configurado.

1. Faça push para o GitHub (branch `main`).
2. No Render: **New + → Blueprint**, conecte o GitHub e escolha este repositório. Confirme em **Apply**.
3. O Render cria o serviço web `trampuu` com:
   - Node 22, `npm ci` no build e `npm start` para iniciar;
   - **disco persistente** de 1 GB em `/var/data` (banco em `/var/data/db`, uploads em `/var/data/uploads`);
   - `SESSION_SECRET` gerado automaticamente; health check em `/healthz`;
   - deploy automático a cada push na `main`.
4. Crie o primeiro admin pela aba **Shell** do serviço:
   ```bash
   npm run create-admin -- email@dominio.com "Nome"
   ```

Observações:
- Disco persistente exige plano pago (**Starter** ou superior). No plano Free o sistema de arquivos é apagado a cada deploy/reinício (banco e uploads somem) e o Shell não fica disponível — use só para testes, removendo o bloco `disk` e trocando `plan` para `free`.
- Com disco, o serviço roda em **uma única instância** (o SQLite não é compartilhado entre instâncias) e o deploy tem alguns segundos de indisponibilidade.
- Sessões ficam no SQLite, então ninguém é deslogado em novos deploys.
- Domínio próprio: **Settings → Custom Domains** (HTTPS automático).

## Rodando sem Docker

```bash
npm install
npm run create-admin -- email@dominio.com "Nome"   # primeiro administrador
npm start        # http://localhost:3000   (ou: npm run dev, com recarga automática)
```

Cada usuário pode trocar a senha em **menu do usuário → Alterar senha** (`/conta/senha`; admins exigem 12+ caracteres).

Variáveis de ambiente opcionais: `PORT`, `SESSION_SECRET` (defina em produção), `APP_NAME`, `DATA_DIR` (pasta do banco, padrão `data/`), `UPLOADS_DIR` (pasta dos uploads, padrão `uploads/`), `DB_FILE` (caminho completo do banco, tem prioridade sobre `DATA_DIR`).

## Fluxos implementados

**Cliente**
1. Busca por texto, categoria, bairro, nota mínima e ordenação (`/buscar`).
2. Perfil do prestador com portfólio antes/depois, distribuição de notas e avaliações (`/prestador/:id`).
3. Cadastro → perfil com endereço (autopreenchimento por CEP) → envio de CPF, antecedentes e selfie. Só pode contatar profissionais com documentos **aprovados** e endereço completo.
4. Abre um chamado com descrição + fotos/vídeos e negocia pelo chat (mensagens, anexos, polling a cada 3 s).
5. Compartilha a localização exata (endereço do perfil + GPS opcional, com mapa). Antes disso o prestador vê só o bairro.
6. Aceita/recusa propostas; após o prestador finalizar, inspeciona a foto e clica em **Serviço concluído** (ou pede ajustes).
7. Avalia com 1–5 estrelas + comentário — aparece no perfil público.

**Prestador**
1. Cadastro com documentos, foto, áreas de atuação, bairros atendidos e portfólio. Só aparece nas buscas após aprovação.
2. Recebe notificação de novo cliente interessado (sino com contador).
3. Conversa, vê fotos e bairro, envia proposta (escopo, valor, prazo).
4. **Marcar Serviço como Concluído** exige foto do resultado.
5. Recebe a avaliação e acumula reputação (nota média, nº de serviços).

**Taxa de inscrição via PIX** (paga uma única vez por usuário, mínimo R$ 20,00)
- O admin configura a chave PIX (CPF, CNPJ, e-mail, telefone ou aleatória), o recebedor, a cidade e o valor em `/admin/pix`, com QR Code de pré-visualização.
- Depois do cadastro, o usuário vai para `/conta/pagamento`: QR Code + PIX Copia e Cola com valor e identificador (`TAXA00000123`) e envio do comprovante.
- Até a validação, painel, perfil, documentos e chamados ficam bloqueados (navegar pelo site, trocar senha e excluir conta continuam liberados). Prestadores sem taxa paga não aparecem nas buscas.
- O admin confere o extrato e confirma ou recusa em `/admin/pagamentos` (o usuário é notificado e, se recusado, reenvia). Também é possível **isentar** um usuário.
- Comprovantes ficam em `uploads/private`, visíveis só para o dono e o admin.

**Exclusão de conta** (`/conta/excluir`, link no fim de "Meu perfil"): exige senha + digitar EXCLUIR. Apaga dados pessoais, documentos, foto, portfólio e mídias enviadas no chat; encerra negociações abertas avisando a outra parte; mantém chamados concluídos e avaliações como "Usuário removido". Fica bloqueada enquanto houver serviço em andamento/aguardando confirmação, e para o último administrador.

**Suporte a usuários** (`/admin/usuarios`): busca por nome, e-mail, telefone, CPF ou ID; ficha de cada usuário com edição de dados pessoais, endereço, foto, áreas/bairros (prestador) e status da verificação; geração de senha temporária (exibida uma única vez, encerra as sessões do usuário); isenção da taxa; e exclusão da conta (exige a senha do admin + digitar o e-mail do usuário; se houver chamados em andamento, o admin pode encerrá-los avisando a outra parte). Todas as ações administrativas ficam registradas no **histórico de suporte** da ficha. O admin não exclui a própria conta por ali nem o último administrador.

**Admin** (`/admin`): métricas e análise/aprovação/recusa de documentos com motivo.

## Segurança
- Senhas com bcrypt; sessão `httpOnly` + `SameSite=lax` (bloqueia POST de outros sites).
- Documentos e mídias do chat ficam em `uploads/private` e só são servidos a participantes/dono/admin.
- Validação de CPF (dígitos verificadores) e CPF único por conta.
- Uploads com tipo e tamanho limitados; nomes aleatórios.
- Todas as transições do chamado são validadas no servidor (quem pode fazer o quê em cada status).

## Estrutura
```
render.yaml          Blueprint de deploy no Render
server.js            app Express
db.js                esquema SQLite e helpers
lib/helpers.js       auth, uploads, validações, formatação
lib/session-store.js sessões persistidas no SQLite
routes/              public, auth, account, jobs (chat), notifications, files, admin
views/               templates EJS (Bootstrap 5)
public/              CSS e JS do front
scripts/create-admin.js  cria/redefine administrador com senha forte
```
