const router = require('express').Router();
const fs = require('fs');
const bcrypt = require('bcryptjs');
const path = require('path');
const { one, all, run, tx, notify, providerStats, providerCategories, providerNeighborhoods } = require('../db');
const h = require('../lib/helpers');
const pix = require('../lib/pix');
const { deletionBlockers, deleteAccount } = require('../lib/account-deletion');

router.use(h.requireAuth);

const UFS = 'AC AL AP AM BA CE DF ES GO MA MT MS MG PA PB PR PE PI RJ RN RS RO RR SC SP SE TO'.split(' ');

function removePublicFile(name) {
  if (name && !name.startsWith('seed/') && !name.includes('..')) fs.rm(path.join(h.PUBLIC_DIR, name), { force: true }, () => {});
}

// ---------- Painel ----------
router.get('/painel', (req, res) => {
  if (req.user.role === 'admin') return res.redirect('/admin');
  const field = req.user.role === 'cliente' ? 'client_id' : 'provider_id';
  const other = req.user.role === 'cliente' ? 'provider_id' : 'client_id';
  const jobs = all(`
    SELECT j.*, o.name AS other_name, o.avatar AS other_avatar, o.neighborhood AS other_neighborhood, c.name AS category_name,
      (SELECT COUNT(*) FROM messages m WHERE m.job_id = j.id AND m.read_at IS NULL
         AND m.sender_id IS NOT NULL AND m.sender_id <> ?) AS unread,
      (SELECT body FROM messages m WHERE m.job_id = j.id ORDER BY m.id DESC LIMIT 1) AS last_message,
      (SELECT 1 FROM reviews r WHERE r.job_id = j.id) AS reviewed
    FROM jobs j JOIN users o ON o.id = j.${other} LEFT JOIN categories c ON c.id = j.category_id
    WHERE j.${field} = ? ORDER BY j.updated_at DESC`, req.user.id, req.user.id);
  const pending = h.pendingRequirements(req.user);
  const stats = req.user.role === 'prestador' ? providerStats(req.user.id) : null;
  const afterOnboarding = !pending.length ? req.session.afterOnboarding : null;
  if (afterOnboarding) delete req.session.afterOnboarding;
  res.render('account/dashboard', { title: 'Meu painel', jobs, pending, stats, afterOnboarding });
});

// ---------- Perfil ----------
router.get('/perfil', (req, res) => {
  res.render('account/profile', {
    title: 'Meu perfil', UFS, errors: [],
    myCategories: providerCategories(req.user.id).map(c => c.id),
    myNeighborhoods: providerNeighborhoods(req.user.id),
  });
});

router.post('/perfil', h.uploadPublicImage.single('avatar'), (req, res) => {
  const u = req.user;
  const t = (k, max) => h.str(req.body[k], max).trim();
  // Após o envio/aprovação dos documentos, o nome fica travado (só o suporte altera):
  // impede que um perfil verificado troque de identidade.
  const nameLocked = ['em_analise', 'aprovado'].includes(u.verification_status);
  const b = {
    name: nameLocked ? u.name : t('name', 120),
    phone: h.onlyDigits(t('phone', 30)),
    bio: t('bio', 2000),
    years_experience: Number(t('years_experience', 4)),
    cep: h.onlyDigits(t('cep', 12)),
    street: t('street', 150), number: t('number', 20), complement: t('complement', 100),
    neighborhood: t('neighborhood', 100), city: t('city', 100), state: t('state', 2),
  };
  const errors = [];
  const phone = b.phone;
  if (b.name.length < 3) errors.push('Nome inválido.');
  if (phone && (phone.length < 10 || phone.length > 11)) errors.push('Telefone deve ter DDD + número.');
  const cep = b.cep;
  if (cep && cep.length !== 8) errors.push('CEP deve ter 8 dígitos.');
  if (b.state && !UFS.includes(b.state)) errors.push('UF inválida.');
  if (t('years_experience', 4) && (!Number.isInteger(b.years_experience) || b.years_experience < 0 || b.years_experience > 70)) {
    errors.push('Anos de experiência inválido (0 a 70).');
  }

  let categoryIds = [];
  let hoods = [];
  if (u.role === 'prestador') {
    categoryIds = h.validCategoryIds(req.body.categories);
    hoods = [...new Set(h.str(req.body.neighborhoods, 5000).split(/[,;\n]/).map(s => s.trim().slice(0, 80)).filter(Boolean))].slice(0, 30);
    if (!categoryIds.length) errors.push('Selecione ao menos uma área de atuação.');
    if (!hoods.length) errors.push('Informe ao menos um bairro atendido.');
  }

  if (errors.length) {
    if (req.file) removePublicFile(req.file.filename);
    return res.status(422).render('account/profile', {
      title: 'Meu perfil', UFS, errors, myCategories: categoryIds, myNeighborhoods: hoods,
      user: { ...u, ...b },
    });
  }

  tx(() => {
    run(`UPDATE users SET name=?, phone=?, bio=?, years_experience=?, cep=?, street=?, number=?, complement=?,
           neighborhood=?, city=?, state=? ${req.file ? ', avatar=?' : ''} WHERE id=?`,
      b.name, phone || null, b.bio || null, b.years_experience || null,
      cep || null, b.street || null, b.number || null, b.complement || null,
      b.neighborhood || null, b.city || null, b.state || null,
      ...(req.file ? [req.file.filename] : []), u.id);
    if (u.role === 'prestador') {
      run('DELETE FROM provider_categories WHERE user_id = ?', u.id);
      for (const cid of categoryIds) run('INSERT OR IGNORE INTO provider_categories VALUES (?,?)', u.id, cid);
      run('DELETE FROM provider_neighborhoods WHERE user_id = ?', u.id);
      for (const n of hoods) run('INSERT OR IGNORE INTO provider_neighborhoods VALUES (?,?)', u.id, n);
    }
  });
  if (req.file) removePublicFile(u.avatar);

  const fresh = h.currentUser(u.id);
  const pending = h.pendingRequirements(fresh);
  if (pending.some(p => p.key === 'docs')) {
    h.flash(req, 'success', 'Perfil salvo! Próximo passo: envie seus documentos para verificação.');
    return res.redirect('/conta/verificacao');
  }
  h.flash(req, 'success', 'Perfil atualizado.');
  res.redirect('/conta/painel');
});

// ---------- Alterar senha ----------
router.get('/senha', (req, res) => res.render('account/password', { title: 'Alterar senha', errors: [] }));

router.post('/senha', (req, res) => {
  const current = h.str(req.body.current, 1000);
  const password = h.str(req.body.password, 1000);
  const password2 = h.str(req.body.password2, 1000);
  const errors = [];
  if (!bcrypt.compareSync(current, req.user.password_hash)) errors.push('Senha atual incorreta.');
  if (password.length < (req.user.role === 'admin' ? 12 : 8)) errors.push(`A nova senha deve ter pelo menos ${req.user.role === 'admin' ? 12 : 8} caracteres.`);
  else if (Buffer.byteLength(password) > 72) errors.push('A nova senha deve ter no máximo 72 caracteres.');
  if (password !== password2) errors.push('As senhas não conferem.');
  if (errors.length) return res.status(422).render('account/password', { title: 'Alterar senha', errors });
  const now = Date.now();
  run('UPDATE users SET password_hash = ?, password_changed_at = ? WHERE id = ?', bcrypt.hashSync(password, 12), now, req.user.id);
  req.session.authAt = now; // esta sessão continua; as demais são encerradas
  h.flash(req, 'success', 'Senha alterada com sucesso.');
  res.redirect(req.user.role === 'admin' ? '/admin' : '/conta/painel');
});

// ---------- Verificação de identidade ----------
router.get('/verificacao', (req, res) => {
  res.render('account/verification', { title: 'Verificação de identidade', errors: [] });
});

const docFields = h.uploadDocs.fields([
  { name: 'doc_cpf', maxCount: 1 }, { name: 'doc_antecedentes', maxCount: 1 }, { name: 'doc_selfie', maxCount: 1 },
]);

router.post('/verificacao', docFields, (req, res) => {
  const u = req.user;
  const files = req.files || {};
  const cleanup = () => Object.values(files).flat().forEach(f => fs.rm(f.path, { force: true }, () => {}));
  if (['em_analise', 'aprovado'].includes(u.verification_status)) {
    cleanup();
    return res.redirect('/conta/verificacao');
  }
  const errors = [];
  const cpf = h.onlyDigits(h.str(req.body.cpf, 30));
  if (!h.isValidCPF(cpf)) errors.push('CPF inválido.');
  else if (one('SELECT 1 FROM users WHERE cpf = ? AND id <> ?', cpf, u.id)) errors.push('Este CPF já está vinculado a outra conta.');
  for (const [field, label] of [['doc_cpf', 'Documento com CPF'], ['doc_antecedentes', 'Certidão de antecedentes criminais'], ['doc_selfie', 'Selfie segurando o documento']]) {
    if (!files[field]) errors.push(`Envie: ${label}.`);
  }
  if (files.doc_selfie && !files.doc_selfie[0].mimetype.startsWith('image/')) errors.push('A selfie precisa ser uma imagem.');
  if (errors.length) {
    cleanup();
    return res.status(422).render('account/verification', { title: 'Verificação de identidade', errors });
  }
  // remove documentos antigos (reenvio após rejeição)
  for (const f of ['doc_cpf', 'doc_antecedentes', 'doc_selfie']) {
    if (u[f]) fs.rm(path.join(h.PRIVATE_DIR, u[f]), { force: true }, () => {});
  }
  run(`UPDATE users SET cpf=?, doc_cpf=?, doc_antecedentes=?, doc_selfie=?, verification_status='em_analise',
       verification_note=NULL WHERE id=?`,
    cpf, files.doc_cpf[0].filename, files.doc_antecedentes[0].filename, files.doc_selfie[0].filename, u.id);
  h.flash(req, 'success', 'Documentos enviados! Nossa equipe fará a análise em breve. Você será notificado.');
  res.redirect('/conta/painel');
});

// ---------- Portfólio (prestador) ----------
router.get('/portfolio', h.requireRole('prestador'), (req, res) => {
  const items = all('SELECT * FROM portfolio_items WHERE provider_id = ? ORDER BY created_at DESC', req.user.id);
  res.render('account/portfolio', { title: 'Meu portfólio', items, errors: [] });
});

router.post('/portfolio', h.requireRole('prestador'),
  h.uploadPublicImage.fields([{ name: 'before_image', maxCount: 1 }, { name: 'after_image', maxCount: 1 }]),
  (req, res) => {
    const files = req.files || {};
    const title = h.str(req.body.title, 120).trim();
    const errors = [];
    if (!title) errors.push('Dê um título ao serviço.');
    if (!files.after_image) errors.push('A foto do resultado ("depois") é obrigatória.');
    if (errors.length) {
      Object.values(files).flat().forEach(f => removePublicFile(f.filename));
      const items = all('SELECT * FROM portfolio_items WHERE provider_id = ? ORDER BY created_at DESC', req.user.id);
      return res.status(422).render('account/portfolio', { title: 'Meu portfólio', items, errors });
    }
    run('INSERT INTO portfolio_items (provider_id, title, description, before_image, after_image) VALUES (?,?,?,?,?)',
      req.user.id, title, h.str(req.body.description, 2000).trim() || null,
      files.before_image?.[0].filename || null, files.after_image[0].filename);
    h.flash(req, 'success', 'Trabalho adicionado ao portfólio.');
    res.redirect('/conta/portfolio');
  });

router.post('/portfolio/:id/excluir', h.requireRole('prestador'), (req, res) => {
  const item = one('SELECT * FROM portfolio_items WHERE id = ? AND provider_id = ?', req.params.id, req.user.id);
  if (item) {
    run('DELETE FROM portfolio_items WHERE id = ?', item.id);
    removePublicFile(item.before_image);
    removePublicFile(item.after_image);
    h.flash(req, 'success', 'Item removido.');
  }
  res.redirect('/conta/portfolio');
});

// ---------- Taxa de inscrição (PIX, paga uma única vez) ----------
router.get('/pagamento', async (req, res, next) => {
  try {
    if (req.user.role === 'admin') return res.redirect('/admin');
    const payment = one('SELECT * FROM payments WHERE user_id = ?', req.user.id);
    const info = await pix.paymentInfo(req.user.id, req.app.locals.APP_NAME);
    res.render('account/payment', { title: 'Taxa de inscrição', payment, info, errors: [] });
  } catch (e) { next(e); }
});

router.post('/pagamento', h.uploadDocs.single('receipt'), async (req, res, next) => {
  try {
    const discard = () => req.file && fs.rm(req.file.path, { force: true }, () => {});
    const payment = one('SELECT * FROM payments WHERE user_id = ?', req.user.id);
    if (req.user.role === 'admin' || payment?.status === 'aprovado' || payment?.status === 'em_analise') {
      discard();
      return res.redirect('/conta/pagamento');
    }
    const info = await pix.paymentInfo(req.user.id, req.app.locals.APP_NAME);
    const errors = [];
    if (!info.ready) errors.push('O pagamento ainda não está disponível. Tente mais tarde.');
    if (!req.file) errors.push('Envie o comprovante do PIX (imagem ou PDF).');
    const payerName = h.str(req.body.payer_name, 120).trim();
    if (payerName.length < 3) errors.push('Informe o nome de quem fez o PIX (como aparece no comprovante).');
    if (errors.length) {
      discard();
      return res.status(422).render('account/payment', { title: 'Taxa de inscrição', payment, info, errors });
    }
    if (payment) { // reenvio após recusa
      if (payment.receipt_file) fs.rm(path.join(h.PRIVATE_DIR, payment.receipt_file), { force: true }, () => {});
      run(`UPDATE payments SET status = 'em_analise', receipt_file = ?, payer_name = ?, amount_cents = ?, txid = ?,
             admin_note = NULL, submitted_at = datetime('now'), reviewed_at = NULL, reviewed_by = NULL WHERE id = ?`,
        req.file.filename, payerName, info.feeCents, info.txid, payment.id);
    } else {
      run('INSERT INTO payments (user_id, amount_cents, txid, receipt_file, payer_name) VALUES (?,?,?,?,?)',
        req.user.id, info.feeCents, info.txid, req.file.filename, payerName);
    }
    for (const a of all(`SELECT id FROM users WHERE role = 'admin' AND deleted_at IS NULL`)) {
      notify(a.id, `Comprovante de taxa de ${req.user.name} (${h.money(info.feeCents)}) aguardando validação`, '/admin/pagamentos');
    }
    h.flash(req, 'success', 'Comprovante enviado! Assim que o pagamento for confirmado, seu acesso será liberado e você será notificado.');
    res.redirect('/conta/pagamento');
  } catch (e) { next(e); }
});

// ---------- Excluir conta ----------
router.get('/excluir', (req, res) => {
  res.render('account/delete', { title: 'Excluir conta', blockers: deletionBlockers(req.user), errors: [] });
});

router.post('/excluir', (req, res, next) => {
  const blockers = deletionBlockers(req.user);
  const errors = [];
  if (!bcrypt.compareSync(h.str(req.body.password, 1000), req.user.password_hash)) errors.push('Senha incorreta.');
  if (h.str(req.body.confirm, 20).trim().toUpperCase() !== 'EXCLUIR') errors.push('Digite EXCLUIR para confirmar.');
  if (blockers.length || errors.length) {
    return res.status(422).render('account/delete', { title: 'Excluir conta', blockers, errors });
  }
  try { deleteAccount(req.user.id); } catch (e) { return next(e); }
  req.session.regenerate(err => {
    if (err) return next(err);
    h.flash(req, 'success', 'Sua conta e seus dados pessoais foram excluídos. Obrigado por ter usado a plataforma.');
    res.redirect('/');
  });
});

module.exports = router;
