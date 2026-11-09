// Exclusão de conta (LGPD): remove dados pessoais e arquivos, mas preserva o histórico
// necessário para a outra parte (chamados concluídos e avaliações), de forma anonimizada.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { one, all, run, tx, notify } = require('../db');
const { PUBLIC_DIR, PRIVATE_DIR } = require('./helpers');

const BLOCKING_STATUS = ['em_andamento', 'aguardando_confirmacao'];

// Retorna motivos que impedem a exclusão agora (lista vazia = pode excluir)
function deletionBlockers(user) {
  const blockers = [];
  const field = user.role === 'prestador' ? 'provider_id' : 'client_id';
  if (user.role !== 'admin') {
    const active = all(`SELECT id, title, status FROM jobs WHERE ${field} = ? AND status IN ('em_andamento','aguardando_confirmacao')`, user.id);
    for (const j of active) blockers.push({ text: `Chamado em andamento: "${j.title}"`, link: `/chamados/${j.id}` });
    // dinheiro em trânsito: comprovante em análise ou valor retido aguardando liberação/estorno
    const money = all(`SELECT p.job_id, j.title FROM job_payments p JOIN jobs j ON j.id = p.job_id
      WHERE p.${field} = ? AND p.status IN ('em_analise','retido') AND j.status NOT IN ('em_andamento','aguardando_confirmacao')`, user.id);
    for (const m of money) blockers.push({ text: `Pagamento pendente no chamado "${m.title}"`, link: `/chamados/${m.job_id}` });
  } else {
    const admins = one(`SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND deleted_at IS NULL`).n;
    if (admins <= 1) blockers.push({ text: 'Você é o único administrador. Crie outro admin antes de excluir esta conta.' });
  }
  return blockers;
}

function rm(dir, name) {
  if (name && !name.includes('/') && !name.includes('..')) fs.rm(path.join(dir, name), { force: true }, () => {});
}

// force: usado pelo suporte (admin) — encerra também chamados em andamento. Nunca remove o último admin.
function deleteAccount(userId, { force = false } = {}) {
  const user = one('SELECT * FROM users WHERE id = ? AND deleted_at IS NULL', userId);
  if (!user) throw new Error('Conta não encontrada.');
  const blockers = deletionBlockers(user);
  const lastAdmin = user.role === 'admin' && blockers.length;
  if (lastAdmin || (blockers.length && !force)) throw new Error('A conta possui pendências que impedem a exclusão.');

  const files = { public: [], private: [] };
  const toNotify = [];

  tx(() => {
    // 1. Negociações abertas são encerradas e a outra parte é avisada
    // (pagamentos retidos desses chamados continuam na fila do admin para estorno/liberação)
    const statuses = force ? "'negociacao','aguardando_pagamento','em_andamento','aguardando_confirmacao'" : "'negociacao','aguardando_pagamento'";
    const open = all(`SELECT * FROM jobs WHERE (client_id = ? OR provider_id = ?) AND status IN (${statuses})`, user.id, user.id);
    for (const j of open) {
      run(`UPDATE jobs SET status = 'cancelado', updated_at = datetime('now') WHERE id = ?`, j.id);
      run(`UPDATE job_payments SET status = 'cancelado' WHERE job_id = ? AND status IN ('aguardando_pagamento','rejeitado')`, j.id);
      run(`INSERT INTO messages (job_id, sender_id, type, body) VALUES (?, NULL, 'system', ?)`, j.id,
        'A conta da outra parte foi removida da plataforma. Este chamado foi encerrado.');
      const otherId = j.client_id === user.id ? j.provider_id : j.client_id;
      toNotify.push([otherId, `O chamado "${j.title}" foi encerrado porque a conta da outra parte foi removida.`, `/chamados/${j.id}`, j.id]);
    }

    // 2. Mídias e localizações enviadas no chat (a foto de conclusão fica como registro do serviço)
    const keep = new Set(all('SELECT completion_photo FROM jobs WHERE completion_photo IS NOT NULL').map(r => r.completion_photo));
    for (const m of all(`SELECT id, type, file FROM messages WHERE sender_id = ? AND (file IS NOT NULL OR type = 'location')`, user.id)) {
      if (m.type === 'location') {
        run(`UPDATE messages SET type = 'text', body = '[localização removida]', meta = NULL WHERE id = ?`, m.id);
      } else if (!keep.has(m.file)) {
        files.private.push(m.file);
        run(`UPDATE messages SET type = 'text', body = '[arquivo removido]', file = NULL WHERE id = ?`, m.id);
      }
    }

    // 3. Perfil profissional e portfólio
    for (const p of all('SELECT before_image, after_image FROM portfolio_items WHERE provider_id = ?', user.id)) {
      files.public.push(p.before_image, p.after_image);
    }
    run('DELETE FROM portfolio_items WHERE provider_id = ?', user.id);
    run('DELETE FROM provider_categories WHERE user_id = ?', user.id);
    run('DELETE FROM provider_neighborhoods WHERE user_id = ?', user.id);
    run('DELETE FROM notifications WHERE user_id = ?', user.id);

    // 4. Anonimiza o usuário (libera e-mail e CPF; login fica impossível)
    files.public.push(user.avatar);
    files.private.push(user.doc_cpf, user.doc_antecedentes, user.doc_selfie);
    // Registros de pagamento de serviços são mantidos (obrigação fiscal/contábil); a antiga taxa de inscrição, se houver, é apagada
    if (one(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'payments'`)) {
      const pay = one('SELECT receipt_file FROM payments WHERE user_id = ?', user.id);
      if (pay) { files.private.push(pay.receipt_file); run('UPDATE payments SET receipt_file = NULL, payer_name = NULL WHERE user_id = ?', user.id); }
    }
    run(`UPDATE users SET
           name = 'Usuário removido', email = ?, password_hash = ?, phone = NULL, avatar = NULL, bio = NULL,
           years_experience = NULL, cep = NULL, street = NULL, number = NULL, complement = NULL,
           neighborhood = NULL, city = NULL, state = NULL, cpf = NULL,
           pix_key_type = NULL, pix_key = NULL, pix_holder = NULL,
           doc_cpf = NULL, doc_antecedentes = NULL, doc_selfie = NULL,
           verification_status = 'nao_enviado', verification_note = NULL, verified_at = NULL,
           deleted_at = datetime('now')
         WHERE id = ?`,
      `removido-${user.id}-${crypto.randomBytes(6).toString('hex')}@excluido.invalid`,
      bcrypt.hashSync(crypto.randomBytes(32).toString('hex'), 4), user.id);
  });

  // Arquivos só são apagados depois que o banco foi atualizado com sucesso
  files.public.filter(Boolean).forEach(f => !f.startsWith('seed/') && rm(PUBLIC_DIR, f));
  files.private.filter(Boolean).forEach(f => rm(PRIVATE_DIR, f));
  for (const n of toNotify) notify(...n);
}

module.exports = { deletionBlockers, deleteAccount, BLOCKING_STATUS };
