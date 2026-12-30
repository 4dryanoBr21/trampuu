const router = require('express').Router();
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const bcrypt = require('bcryptjs');
const { one, all, run, tx, notify, setSetting, audit, providerCategories, providerNeighborhoods } = require('../db');
const { requireRole, flash, money, onlyDigits, isValidCPF, PUBLIC_DIR, uploadPublicImage, uploadDocs, str, validCategoryIds } = require('../lib/helpers');
const { deletionBlockers, deleteAccount } = require('../lib/account-deletion');
const pix = require('../lib/pix');

router.use(requireRole('admin'));

router.get('/', (req, res) => {
  const pending = all(`SELECT * FROM users WHERE verification_status = 'em_analise' AND deleted_at IS NULL ORDER BY created_at`);
  const counts = one(`SELECT
      (SELECT COUNT(*) FROM users WHERE role = 'cliente' AND deleted_at IS NULL) AS clientes,
      (SELECT COUNT(*) FROM users WHERE role = 'prestador' AND deleted_at IS NULL) AS prestadores,
      (SELECT COUNT(*) FROM jobs) AS chamados,
      (SELECT COUNT(*) FROM jobs WHERE status = 'concluido') AS concluidos,
      (SELECT ROUND(AVG(rating),2) FROM reviews) AS media,
      (SELECT COUNT(*) FROM job_payments WHERE status = 'em_analise') AS pagamentos_pendentes,
      (SELECT COUNT(*) FROM job_payments WHERE status = 'liberado') AS repasses_pendentes,
      (SELECT COALESCE(SUM(total_cents),0) FROM job_payments WHERE status IN ('retido','liberado')) AS retido,
      (SELECT COALESCE(SUM(fee_cents),0) FROM job_payments WHERE status IN ('retido','liberado','repassado')) AS arrecadado`);
  const users = all(`SELECT id, role, name, email, verification_status, created_at, pix_key FROM users
                     WHERE role <> 'admin' AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 50`);
  res.render('admin/index', { title: 'Administração', pending, counts, users, pixReady: pix.pixConfig().ready });
});

router.get('/verificacao/:id', (req, res) => {
  const u = one(`SELECT * FROM users WHERE id = ? AND role <> 'admin' AND deleted_at IS NULL`, req.params.id);
  if (!u) return res.redirect('/admin');
  res.render('admin/verify', { title: 'Analisar documentos', target: u });
});

router.post('/verificacao/:id', (req, res) => {
  const u = one(`SELECT * FROM users WHERE id = ? AND verification_status = 'em_analise' AND deleted_at IS NULL`, req.params.id);
  if (!u) return res.redirect('/admin');
  if (req.body.decision === 'aprovar') {
    run(`UPDATE users SET verification_status = 'aprovado', verified_at = datetime('now'), verification_note = NULL WHERE id = ?`, u.id);
    audit(req.user.id, u.id, 'aprovou os documentos');
    notify(u.id, u.role === 'prestador'
      ? 'Seus documentos foram aprovados! Seu perfil já aparece nas buscas.'
      : 'Seus documentos foram aprovados! Você já pode contatar profissionais.', '/conta/painel');
    flash(req, 'success', `${u.name} aprovado(a).`);
  } else {
    const note = str(req.body.note, 300).trim() || 'Documentos ilegíveis ou inconsistentes.';
    run(`UPDATE users SET verification_status = 'rejeitado', verification_note = ? WHERE id = ?`, note, u.id);
    audit(req.user.id, u.id, 'recusou os documentos', note);
    notify(u.id, `Sua verificação foi recusada: ${note} Envie novamente.`, '/conta/verificacao');
    flash(req, 'info', `${u.name} rejeitado(a).`);
  }
  res.redirect('/admin');
});

// ---------- Configuração do PIX da plataforma (recebe os pagamentos dos clientes) ----------
const PREVIEW_CENTS = 105; // R$ 1,05: valor de teste da pré-visualização

router.get('/pix', async (req, res, next) => {
  try {
    const cfg = pix.pixConfig();
    const preview = cfg.ready ? await pix.chargeInfo({ amountCents: PREVIEW_CENTS, txid: pix.txidFor(0), description: `Teste ${req.app.locals.APP_NAME}` }) : null;
    res.render('admin/pix', { title: 'Configuração do PIX', cfg, KEY_TYPES: pix.KEY_TYPES, errors: [], preview });
  } catch (e) { next(e); }
});

router.post('/pix', (req, res) => {
  const [key_type, key, name, city] = ['key_type', 'key', 'name', 'city'].map(k => str(req.body[k], 200));
  const errors = [];
  if (!pix.KEY_TYPES[key_type]) errors.push('Selecione o tipo da chave.');
  const normalized = pix.normalizeKey(key_type, key);
  if (pix.KEY_TYPES[key_type] && !normalized) errors.push(`Chave PIX inválida para o tipo ${pix.KEY_TYPES[key_type]}.`);
  if (name.trim().length < 3) errors.push('Informe o nome do recebedor (titular da conta).');
  if (city.trim().length < 2) errors.push('Informe a cidade do recebedor.');
  if (errors.length) {
    return res.status(422).render('admin/pix', { title: 'Configuração do PIX', KEY_TYPES: pix.KEY_TYPES, errors, preview: null,
      cfg: { keyType: key_type, key, name, city } });
  }
  setSetting('pix_key_type', key_type);
  setSetting('pix_key', normalized);
  setSetting('pix_name', name.trim().slice(0, 60));
  setSetting('pix_city', city.trim().slice(0, 40));
  audit(req.user.id, null, 'alterou a chave PIX da plataforma', `${pix.KEY_TYPES[key_type]}: ${normalized}`);
  flash(req, 'success', 'Configuração do PIX salva. Confira o QR Code de teste abaixo.');
  res.redirect('/admin/pix?preview=1');
});

// ---------- Pagamentos dos serviços (custódia) ----------
const PAY_TABS = ['em_analise', 'retido', 'liberado', 'repassado', 'aguardando_pagamento', 'rejeitado', 'estornado'];

router.get('/pagamentos', (req, res) => {
  const status = PAY_TABS.includes(req.query.status) ? req.query.status : 'em_analise';
  const payments = all(`SELECT p.*, j.title, j.status AS job_status, c.name AS client_name, c.email AS client_email,
      pr.name AS provider_name, pr.email AS provider_email, a.name AS reviewer
    FROM job_payments p JOIN jobs j ON j.id = p.job_id JOIN users c ON c.id = p.client_id JOIN users pr ON pr.id = p.provider_id
    LEFT JOIN users a ON a.id = p.reviewed_by
    WHERE p.status = ? ORDER BY p.id ${['em_analise', 'liberado'].includes(status) ? 'ASC' : 'DESC'} LIMIT 200`, status);
  const counts = Object.fromEntries(all('SELECT status, COUNT(*) AS n FROM job_payments GROUP BY status').map(r => [r.status, r.n]));
  res.render('admin/payments', { title: 'Pagamentos dos serviços', payments, status, counts, PAY_TABS });
});

function jobMessage(jobId, body) {
  run(`INSERT INTO messages (job_id, sender_id, type, body) VALUES (?, NULL, 'system', ?)`, jobId, body);
  run(`UPDATE jobs SET updated_at = datetime('now') WHERE id = ?`, jobId);
}

function loadPayment(id, status) {
  return one(`SELECT p.*, j.title, j.status AS job_status FROM job_payments p JOIN jobs j ON j.id = p.job_id
              WHERE p.id = ? AND p.status = ?`, id, status);
}

// Confirma (ou recusa) o recebimento do PIX do cliente
router.post('/pagamentos/:id/confirmar', (req, res) => {
  const p = loadPayment(req.params.id, 'em_analise');
  if (!p) return res.redirect('/admin/pagamentos');
  if (req.body.decision === 'aprovar') {
    tx(() => {
      run(`UPDATE job_payments SET status = 'retido', confirmed_at = datetime('now'), reviewed_by = ?, admin_note = NULL WHERE id = ?`, req.user.id, p.id);
      run(`UPDATE jobs SET status = 'em_andamento' WHERE id = ? AND status = 'aguardando_pagamento'`, p.job_id);
      jobMessage(p.job_id, `Pagamento de ${money(p.total_cents)} confirmado e retido na plataforma. O profissional já pode iniciar o serviço.`);
      audit(req.user.id, p.client_id, 'confirmou o pagamento de um serviço', `chamado #${p.job_id} · ${money(p.total_cents)}`);
    });
    notify(p.provider_id, `Pagamento confirmado em "${p.title}"! Pode iniciar o serviço.`, `/chamados/${p.job_id}`, p.job_id);
    notify(p.client_id, `Recebemos seu pagamento de ${money(p.total_cents)} para "${p.title}". O valor fica retido até você aprovar o serviço.`, `/chamados/${p.job_id}`, p.job_id);
    flash(req, 'success', `Pagamento do chamado #${p.job_id} confirmado.`);
  } else {
    const note = str(req.body.note, 300).trim() || 'Não localizamos o pagamento na conta.';
    tx(() => {
      run(`UPDATE job_payments SET status = 'rejeitado', reviewed_by = ?, admin_note = ? WHERE id = ?`, req.user.id, note, p.id);
      jobMessage(p.job_id, `Pagamento não confirmado: ${note} O cliente pode enviar o comprovante novamente.`);
      audit(req.user.id, p.client_id, 'recusou o pagamento de um serviço', `chamado #${p.job_id} · ${note}`);
    });
    notify(p.client_id, `Pagamento de "${p.title}" não confirmado: ${note}`, `/chamados/${p.job_id}`, p.job_id);
    flash(req, 'info', `Pagamento do chamado #${p.job_id} recusado.`);
  }
  res.redirect('/admin/pagamentos');
});

// Registra que o valor foi transferido para a chave PIX do profissional
router.post('/pagamentos/:id/repassar', uploadDocs.single('receipt'), (req, res) => {
  const p = loadPayment(req.params.id, 'liberado');
  if (!p) { if (req.file) fs.rm(req.file.path, { force: true }, () => {}); return res.redirect('/admin/pagamentos?status=liberado'); }
  const note = str(req.body.note, 300).trim() || null;
  tx(() => {
    run(`UPDATE job_payments SET status = 'repassado', paid_out_at = datetime('now'), reviewed_by = ?, admin_note = ?, payout_receipt_file = ? WHERE id = ?`,
      req.user.id, note, req.file?.filename || null, p.id);
    jobMessage(p.job_id, `Repasse de ${money(p.service_cents)} enviado para a chave PIX do profissional.`);
    audit(req.user.id, p.provider_id, 'repassou o pagamento de um serviço', `chamado #${p.job_id} · ${money(p.service_cents)} → ${p.payout_pix_key || 'sem chave'}`);
  });
  notify(p.provider_id, `Você recebeu ${money(p.service_cents)} via PIX pelo serviço "${p.title}".`, '/conta/pix', p.job_id);
  flash(req, 'success', `Repasse do chamado #${p.job_id} registrado.`);
  res.redirect('/admin/pagamentos?status=liberado');
});

// Mediação: valor retido pode ser liberado ao profissional ou estornado ao cliente pelo suporte
router.post('/pagamentos/:id/mediar', (req, res) => {
  const p = loadPayment(req.params.id, 'retido');
  if (!p) return res.redirect('/admin/pagamentos?status=retido');
  const note = str(req.body.note, 300).trim();
  if (note.length < 5) { flash(req, 'danger', 'Descreva o motivo da decisão.'); return res.redirect('/admin/pagamentos?status=retido'); }
  if (req.body.decision === 'liberar') {
    const pr = one('SELECT pix_key_type, pix_key, pix_holder FROM users WHERE id = ?', p.provider_id);
    tx(() => {
      run(`UPDATE job_payments SET status = 'liberado', released_at = datetime('now'), reviewed_by = ?, admin_note = ?,
           payout_pix_type = ?, payout_pix_key = ?, payout_pix_holder = ? WHERE id = ?`,
        req.user.id, note, pr?.pix_key_type || null, pr?.pix_key || null, pr?.pix_holder || null, p.id);
      jobMessage(p.job_id, `O suporte liberou o pagamento ao profissional. Motivo: ${note}`);
      audit(req.user.id, p.provider_id, 'liberou um pagamento retido', `chamado #${p.job_id} · ${note}`);
    });
    notify(p.provider_id, `O suporte liberou o pagamento de "${p.title}". O repasse está em processamento.`, '/conta/pix', p.job_id);
    notify(p.client_id, `O suporte liberou ao profissional o pagamento de "${p.title}".`, `/chamados/${p.job_id}`, p.job_id);
    flash(req, 'success', `Pagamento do chamado #${p.job_id} liberado para repasse.`);
    return res.redirect('/admin/pagamentos?status=liberado');
  }
  if (req.body.decision === 'estornar') {
    tx(() => {
      run(`UPDATE job_payments SET status = 'estornado', reviewed_by = ?, admin_note = ? WHERE id = ?`, req.user.id, note, p.id);
      run(`UPDATE jobs SET status = 'cancelado' WHERE id = ? AND status <> 'concluido'`, p.job_id);
      jobMessage(p.job_id, `O suporte estornou o pagamento de ${money(p.total_cents)} ao cliente. Motivo: ${note}`);
      audit(req.user.id, p.client_id, 'estornou um pagamento', `chamado #${p.job_id} · ${money(p.total_cents)} · ${note}`);
    });
    notify(p.client_id, `Seu pagamento de ${money(p.total_cents)} em "${p.title}" foi estornado.`, `/chamados/${p.job_id}`, p.job_id);
    notify(p.provider_id, `O pagamento de "${p.title}" foi estornado ao cliente pelo suporte.`, `/chamados/${p.job_id}`, p.job_id);
    flash(req, 'info', `Pagamento do chamado #${p.job_id} estornado. Faça a devolução do PIX ao cliente pelo app do banco.`);
  }
  res.redirect('/admin/pagamentos?status=retido');
});

// ---------- Gerenciamento de usuários (suporte) ----------
const UFS = 'AC AL AP AM BA CE DF ES GO MA MT MS MG PA PB PR PE PI RJ RN RS RO RR SC SP SE TO'.split(' ');
const EDITABLE = ['name', 'email', 'phone', 'bio', 'years_experience', 'cep', 'street', 'number', 'complement',
  'neighborhood', 'city', 'state', 'cpf', 'verification_status', 'verification_note'];

router.get('/usuarios', (req, res) => {
  const q = str(req.query.q, 200).trim();
  const role = ['cliente', 'prestador', 'admin'].includes(req.query.tipo) ? req.query.tipo : '';
  const where = ['deleted_at IS NULL'];
  const params = [];
  if (q) {
    where.push('(name LIKE ? OR email LIKE ? OR phone LIKE ? OR cpf LIKE ? OR CAST(id AS TEXT) = ?)');
    const like = `%${q}%`, digits = onlyDigits(q);
    params.push(like, like, digits ? `%${digits}%` : like, digits ? `%${digits}%` : like, q);
  }
  if (role) { where.push('role = ?'); params.push(role); }
  const users = all(`SELECT id, role, name, email, phone, verification_status, created_at, pix_key
    FROM users WHERE ${where.join(' AND ')} ORDER BY created_at DESC LIMIT 200`, ...params);
  res.render('admin/users', { title: 'Usuários', users, q, role });
});

function loadTarget(req, res) {
  const u = one('SELECT * FROM users WHERE id = ? AND deleted_at IS NULL', req.params.id);
  if (!u) { flash(req, 'warning', 'Usuário não encontrado ou já excluído.'); res.redirect('/admin/usuarios'); return null; }
  return u;
}

function renderUser(req, res, target, extra = {}) {
  const field = target.role === 'prestador' ? 'provider_id' : 'client_id';
  res.render('admin/user', {
    title: target.name, target, UFS, tempPassword: null,
    errors: [], values: target,
    myCategories: providerCategories(target.id).map(c => c.id),
    myNeighborhoods: providerNeighborhoods(target.id),
    payments: target.role === 'admin' ? [] : all(`SELECT p.*, j.title FROM job_payments p JOIN jobs j ON j.id = p.job_id
      WHERE p.client_id = ? OR p.provider_id = ? ORDER BY p.id DESC LIMIT 20`, target.id, target.id),
    jobs: target.role === 'admin' ? [] : all(`SELECT id, title, status, updated_at FROM jobs WHERE ${field} = ? ORDER BY updated_at DESC LIMIT 20`, target.id),
    blockers: deletionBlockers(target),
    log: all(`SELECT l.*, a.name AS admin_name FROM admin_audit l LEFT JOIN users a ON a.id = l.admin_id
              WHERE l.target_user_id = ? ORDER BY l.id DESC LIMIT 30`, target.id),
    ...extra,
  });
}

router.get('/usuarios/:id', (req, res) => {
  const target = loadTarget(req, res);
  if (!target) return;
  const tp = req.session.tempPassword;
  delete req.session.tempPassword; // exibida uma única vez
  renderUser(req, res, target, { tempPassword: tp && tp.userId === target.id ? tp.password : null });
});

router.post('/usuarios/:id', uploadPublicImage.single('avatar'), (req, res) => {
  const target = loadTarget(req, res);
  if (!target) return req.file && fs.rm(req.file.path, { force: true }, () => {});
  const b = req.body;
  const t = (k, max) => str(b[k], max).trim();
  const years = Number(t('years_experience', 4));
  const v = {
    name: t('name', 120),
    email: t('email', 254).toLowerCase(),
    phone: onlyDigits(t('phone', 30)) || null,
    bio: t('bio', 2000) || null,
    years_experience: Number.isInteger(years) && years > 0 && years <= 70 ? years : null,
    cep: onlyDigits(t('cep', 12)) || null,
    street: t('street', 150) || null,
    number: t('number', 20) || null,
    complement: t('complement', 100) || null,
    neighborhood: t('neighborhood', 100) || null,
    city: t('city', 100) || null,
    state: t('state', 2) || null,
    cpf: onlyDigits(t('cpf', 30)) || null,
    verification_status: t('verification_status', 20),
    verification_note: t('verification_note', 300) || null,
  };
  const errors = [];
  if (v.name.length < 3) errors.push('Nome inválido.');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v.email)) errors.push('E-mail inválido.');
  else if (one('SELECT 1 FROM users WHERE email = ? AND id <> ?', v.email, target.id)) errors.push('Este e-mail já pertence a outra conta.');
  if (v.phone && (v.phone.length < 10 || v.phone.length > 11)) errors.push('Telefone deve ter DDD + número.');
  if (v.cep && v.cep.length !== 8) errors.push('CEP deve ter 8 dígitos.');
  if (v.state && !UFS.includes(v.state)) errors.push('UF inválida.');
  if (v.cpf && !isValidCPF(v.cpf)) errors.push('CPF inválido.');
  else if (v.cpf && one('SELECT 1 FROM users WHERE cpf = ? AND id <> ?', v.cpf, target.id)) errors.push('Este CPF já pertence a outra conta.');
  if (!['nao_enviado', 'em_analise', 'aprovado', 'rejeitado'].includes(v.verification_status)) errors.push('Status de verificação inválido.');

  let categoryIds = [], hoods = [];
  if (target.role === 'prestador') {
    categoryIds = validCategoryIds(b.categories);
    hoods = [...new Set(str(b.neighborhoods, 5000).split(/[,;\n]/).map(x => x.trim().slice(0, 80)).filter(Boolean))].slice(0, 30);
  }
  if (errors.length) {
    if (req.file) fs.rm(req.file.path, { force: true }, () => {});
    res.status(422);
    return renderUser(req, res, target, { errors, values: { ...target, ...v }, myCategories: categoryIds, myNeighborhoods: hoods });
  }

  // registra só o que mudou (sem gravar dados sensíveis completos no log)
  const LABELS = { name: 'nome', email: 'e-mail', phone: 'telefone', bio: 'sobre', years_experience: 'experiência', cep: 'CEP',
    street: 'rua', number: 'número', complement: 'complemento', neighborhood: 'bairro', city: 'cidade', state: 'UF', cpf: 'CPF',
    verification_status: 'status da verificação', verification_note: 'obs. da verificação' };
  const changed = EDITABLE.filter(k => String(target[k] ?? '') !== String(v[k] ?? '')).map(k => LABELS[k]);
  const removeAvatar = b.remove_avatar === '1' && target.avatar;
  tx(() => {
    run(`UPDATE users SET ${EDITABLE.map(k => `${k} = ?`).join(', ')}${req.file ? ', avatar = ?' : removeAvatar ? ', avatar = NULL' : ''}
         ${v.verification_status === 'aprovado' && target.verification_status !== 'aprovado' ? ", verified_at = datetime('now')" : ''}
         WHERE id = ?`, ...EDITABLE.map(k => v[k]), ...(req.file ? [req.file.filename] : []), target.id);
    if (target.role === 'prestador') {
      const before = JSON.stringify([providerCategories(target.id).map(c => c.id).sort(), providerNeighborhoods(target.id).sort()]);
      run('DELETE FROM provider_categories WHERE user_id = ?', target.id);
      for (const cid of categoryIds) run('INSERT OR IGNORE INTO provider_categories VALUES (?,?)', target.id, cid);
      run('DELETE FROM provider_neighborhoods WHERE user_id = ?', target.id);
      for (const n of hoods) run('INSERT OR IGNORE INTO provider_neighborhoods VALUES (?,?)', target.id, n);
      if (before !== JSON.stringify([categoryIds.sort(), hoods.sort()])) changed.push('áreas/bairros');
    }
    if (req.file || removeAvatar) changed.push('foto');
    if (changed.length) audit(req.user.id, target.id, 'editou dados', changed.join(', '));
  });
  if ((req.file || removeAvatar) && target.avatar && !target.avatar.startsWith('seed/')) {
    fs.rm(path.join(PUBLIC_DIR, target.avatar), { force: true }, () => {});
  }
  if (changed.length && target.id !== req.user.id) {
    notify(target.id, 'Seus dados de cadastro foram atualizados pela equipe de suporte.', '/conta/perfil');
  }
  flash(req, 'success', changed.length ? `Alterações salvas: ${changed.join(', ')}.` : 'Nenhuma alteração.');
  res.redirect(`/admin/usuarios/${target.id}`);
});

// Gera uma senha temporária (mostrada uma única vez) e encerra as sessões do usuário
router.post('/usuarios/:id/senha', (req, res) => {
  const target = loadTarget(req, res);
  if (!target) return;
  if (target.id === req.user.id) { flash(req, 'warning', 'Para sua própria conta, use “Alterar senha”.'); return res.redirect(`/admin/usuarios/${target.id}`); }
  const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
  const temp = Array.from(crypto.randomBytes(12), x => ALPHABET[x % ALPHABET.length]).join('');
  run('UPDATE users SET password_hash = ?, password_changed_at = ? WHERE id = ?', bcrypt.hashSync(temp, 12), Date.now(), target.id);
  audit(req.user.id, target.id, 'redefiniu a senha');
  req.session.tempPassword = { userId: target.id, password: temp };
  res.redirect(`/admin/usuarios/${target.id}#senha`);
});

router.post('/usuarios/:id/excluir', (req, res, next) => {
  const target = loadTarget(req, res);
  if (!target) return;
  const back = msg => { flash(req, 'danger', msg); res.redirect(`/admin/usuarios/${target.id}#excluir`); };
  if (target.id === req.user.id) return back('Para excluir sua própria conta, use Meu perfil → Excluir conta.');
  if (!bcrypt.compareSync(str(req.body.admin_password, 1000), req.user.password_hash)) return back('Sua senha de administrador está incorreta.');
  if (str(req.body.confirm, 254).trim().toLowerCase() !== target.email) return back('Digite o e-mail do usuário exatamente para confirmar.');
  const blockers = deletionBlockers(target);
  const force = req.body.force === '1';
  if (blockers.length && (target.role === 'admin' || !force)) return back('Há pendências: marque a opção para encerrar os chamados em andamento.');
  const reason = str(req.body.reason, 300).trim() || null;
  try {
    deleteAccount(target.id, { force });
    audit(req.user.id, target.id, 'excluiu a conta', [force && blockers.length ? 'chamados em andamento encerrados' : null, reason].filter(Boolean).join(' · ') || null);
  } catch (e) { return next(e); }
  flash(req, 'success', `Conta de ${target.name} excluída.`);
  res.redirect('/admin/usuarios');
});

module.exports = router;
