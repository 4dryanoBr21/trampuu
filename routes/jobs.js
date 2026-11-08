const router = require('express').Router();
const fs = require('fs');
const crypto = require('crypto');
const { one, all, run, tx, notify, providerCategories } = require('../db');
const h = require('../lib/helpers');

router.use(h.requireAuth);

// ---------- Utilidades ----------
function loadJob(req, res) {
  const job = one(`
    SELECT j.*, c.name AS category_name,
           cl.name AS client_name, cl.avatar AS client_avatar, cl.neighborhood AS client_neighborhood,
           cl.city AS client_city, cl.state AS client_state, cl.verification_status AS client_verification,
           pr.name AS provider_name, pr.avatar AS provider_avatar, pr.phone AS provider_phone,
           pr.verification_status AS provider_verification
    FROM jobs j JOIN users cl ON cl.id = j.client_id JOIN users pr ON pr.id = j.provider_id
    LEFT JOIN categories c ON c.id = j.category_id WHERE j.id = ?`, req.params.id);
  const allowed = job && (job.client_id === req.user.id || job.provider_id === req.user.id || req.user.role === 'admin');
  if (!allowed) {
    res.status(404).render('error', { title: 'Chamado não encontrado', message: 'Este chamado não existe ou você não participa dele.' });
    return null;
  }
  job.isClient = job.client_id === req.user.id;
  job.isProvider = job.provider_id === req.user.id;
  job.otherId = job.isClient ? job.provider_id : job.client_id;
  return job;
}

function addMessage(jobId, senderId, type, body = null, file = null, meta = null) {
  const info = run('INSERT INTO messages (job_id, sender_id, type, body, file, meta) VALUES (?,?,?,?,?,?)',
    jobId, senderId, type, body, file, meta ? JSON.stringify(meta) : null);
  run(`UPDATE jobs SET updated_at = datetime('now') WHERE id = ?`, jobId);
  return Number(info.lastInsertRowid);
}

// Notifica sobre nova mensagem sem inundar: só se não houver notificação pendente do mesmo chamado
function notifyMessage(job, fromUser) {
  const pending = one('SELECT 1 FROM notifications WHERE user_id = ? AND job_id = ? AND read_at IS NULL', job.otherId, job.id);
  if (!pending) notify(job.otherId, `Nova mensagem de ${fromUser.name} em "${job.title}"`, `/chamados/${job.id}`, job.id);
}

function stateKey(job) {
  const proposals = one(`SELECT GROUP_CONCAT(id || ':' || meta) AS k FROM messages WHERE job_id = ? AND type = 'proposal'`, job.id).k || '';
  return crypto.createHash('sha1').update(`${job.status}|${job.address_shared}|${proposals}`).digest('hex').slice(0, 16);
}

function renderMessages(req, messages, job) {
  return new Promise((resolve, reject) => {
    req.app.render('partials/messages', { messages, job, user: req.user, h }, (err, html) => err ? reject(err) : resolve(html));
  });
}

function fetchMessages(jobId, afterId = 0) {
  return all(`SELECT m.*, u.name AS sender_name, u.avatar AS sender_avatar FROM messages m
              LEFT JOIN users u ON u.id = m.sender_id WHERE m.job_id = ? AND m.id > ? ORDER BY m.id`, jobId, afterId)
    .map(m => ({ ...m, meta: m.meta ? JSON.parse(m.meta) : null }));
}

function markRead(job, userId) {
  run(`UPDATE messages SET read_at = datetime('now') WHERE job_id = ? AND sender_id <> ? AND read_at IS NULL`, job.id, userId);
  run(`UPDATE notifications SET read_at = datetime('now') WHERE job_id = ? AND user_id = ? AND read_at IS NULL`, job.id, userId);
}

const isOpen = job => ['negociacao', 'em_andamento', 'aguardando_confirmacao'].includes(job.status);
const wantsJson = req => req.xhr || req.get('accept')?.includes('application/json');

function done(req, res, job, type, msg) {
  if (wantsJson(req)) return res.status(type === 'danger' ? 400 : 200).json({ ok: type !== 'danger', message: msg });
  if (msg) h.flash(req, type, msg);
  res.redirect(`/chamados/${job.id}`);
}

function removeUploaded(files) {
  [].concat(files || []).forEach(f => f && fs.rm(f.path, { force: true }, () => {}));
}

// ---------- Novo chamado (cliente → prestador) ----------
function clientGate(req, res, next) {
  if (req.user.role !== 'cliente') {
    h.flash(req, 'warning', 'Apenas contas de cliente podem solicitar serviços.');
    return res.redirect(h.backUrl(req, '/'));
  }
  const pending = h.pendingRequirements(req.user);
  if (pending.length) {
    req.session.afterOnboarding = req.originalUrl.startsWith('/chamados/novo') ? req.originalUrl : null;
    h.flash(req, 'warning', 'Por segurança, conclua seu cadastro antes de contatar um profissional: '
      + pending.map(p => p.label.toLowerCase()).join(', ') + '.');
    return res.redirect('/conta/painel');
  }
  next();
}

// Já existe uma negociação aberta com este prestador? Evita chamados duplicados (clique duplo, reenvio do formulário)
const MAX_OPEN_NEGOTIATIONS = 10;
function openNegotiation(clientId, providerId) {
  return one(`SELECT id FROM jobs WHERE client_id = ? AND provider_id = ? AND status = 'negociacao' ORDER BY id DESC`, clientId, providerId);
}

router.get('/novo', clientGate, (req, res) => {
  const existing = openNegotiation(req.user.id, Number(req.query.prestador));
  if (existing) {
    h.flash(req, 'info', 'Você já tem uma negociação aberta com este profissional. Continue por aqui.');
    return res.redirect(`/chamados/${existing.id}`);
  }
  const provider = one(`SELECT * FROM users WHERE id = ? AND role = 'prestador' AND verification_status = 'aprovado'
    AND EXISTS (SELECT 1 FROM payments WHERE user_id = users.id AND status = 'aprovado')`, req.query.prestador);
  if (!provider) return res.status(404).render('error', { title: 'Profissional não encontrado', message: 'Selecione um profissional verificado.' });
  res.render('jobs/new', { title: 'Solicitar orçamento', provider, categories: providerCategories(provider.id), errors: [], values: {} });
});

router.post('/novo', clientGate, h.uploadChatMedia.array('media', 6), (req, res) => {
  const provider = one(`SELECT * FROM users WHERE id = ? AND role = 'prestador' AND verification_status = 'aprovado'
    AND EXISTS (SELECT 1 FROM payments WHERE user_id = users.id AND status = 'aprovado')`, req.body.provider_id);
  if (!provider) { removeUploaded(req.files); return res.redirect('/buscar'); }
  const existing = openNegotiation(req.user.id, provider.id);
  if (existing) {
    removeUploaded(req.files);
    h.flash(req, 'info', 'Você já tem uma negociação aberta com este profissional. Continue por aqui.');
    return res.redirect(`/chamados/${existing.id}`);
  }
  if (one(`SELECT COUNT(*) AS n FROM jobs WHERE client_id = ? AND status = 'negociacao'`, req.user.id).n >= MAX_OPEN_NEGOTIATIONS) {
    removeUploaded(req.files);
    h.flash(req, 'warning', `Você já tem ${MAX_OPEN_NEGOTIATIONS} negociações abertas. Conclua ou encerre alguma antes de abrir outra.`);
    return res.redirect('/conta/painel');
  }
  const categories = providerCategories(provider.id);
  const title = h.str(req.body.title, 150).trim();
  const description = h.str(req.body.description, 4000).trim();
  const categoryId = Number(req.body.category_id);
  const errors = [];
  if (title.length < 5) errors.push('Descreva em poucas palavras o serviço (mín. 5 caracteres).');
  if (description.length < 15) errors.push('Detalhe melhor o problema (mín. 15 caracteres).');
  if (!categories.some(c => c.id === categoryId)) errors.push('Escolha uma categoria atendida por este profissional.');
  if (errors.length) {
    removeUploaded(req.files);
    return res.status(422).render('jobs/new', { title: 'Solicitar orçamento', provider, categories, errors, values: { title, description, category_id: categoryId } });
  }
  const jobId = tx(() => {
    const info = run('INSERT INTO jobs (client_id, provider_id, category_id, title, description) VALUES (?,?,?,?,?)',
      req.user.id, provider.id, categoryId, title, description);
    const id = Number(info.lastInsertRowid);
    addMessage(id, null, 'system', `Chamado aberto por ${req.user.name}. Bairro do serviço: ${req.user.neighborhood} – ${req.user.city}/${req.user.state}.`);
    addMessage(id, req.user.id, 'text', description);
    for (const f of req.files || []) addMessage(id, req.user.id, f.mimetype.startsWith('video/') ? 'video' : 'image', null, f.filename);
    notify(provider.id, `Novo cliente interessado: ${req.user.name} quer um orçamento para "${title}"`, `/chamados/${id}`, id);
    return id;
  });
  h.flash(req, 'success', 'Solicitação enviada! Converse com o profissional por aqui.');
  res.redirect(`/chamados/${jobId}`);
});

// ---------- Sala do chamado (chat) ----------
router.get('/:id', async (req, res, next) => {
  try {
    const job = loadJob(req, res);
    if (!job) return;
    if (job.isClient || job.isProvider) markRead(job, req.user.id);
    const messages = fetchMessages(job.id);
    const review = one('SELECT * FROM reviews WHERE job_id = ?', job.id);
    res.render('jobs/show', {
      title: job.title, job, review,
      messagesHtml: await renderMessages(req, messages, job),
      lastId: messages.length ? messages[messages.length - 1].id : 0,
      stateKey: stateKey(job),
      clientUser: job.isClient ? req.user : null,
    });
  } catch (e) { next(e); }
});

// Polling: retorna mensagens novas já renderizadas
router.get('/:id/mensagens', async (req, res, next) => {
  try {
    const job = loadJob(req, res);
    if (!job) return;
    const messages = fetchMessages(job.id, Number(req.query.after) || 0);
    if (messages.length && (job.isClient || job.isProvider)) markRead(job, req.user.id);
    res.json({
      html: messages.length ? await renderMessages(req, messages, job) : '',
      lastId: messages.length ? messages[messages.length - 1].id : Number(req.query.after) || 0,
      stateKey: stateKey(job),
    });
  } catch (e) { next(e); }
});

router.post('/:id/mensagens', h.uploadChatMedia.array('media', 6), (req, res) => {
  const job = loadJob(req, res);
  if (!job) return removeUploaded(req.files);
  if (!(job.isClient || job.isProvider) || !isOpen(job)) {
    removeUploaded(req.files);
    return done(req, res, job, 'danger', 'Este chamado não aceita novas mensagens.');
  }
  const body = h.str(req.body.body, 4000).trim();
  if (!body && !req.files?.length) return done(req, res, job, 'danger', 'Mensagem vazia.');
  tx(() => {
    if (body) addMessage(job.id, req.user.id, 'text', body);
    for (const f of req.files || []) addMessage(job.id, req.user.id, f.mimetype.startsWith('video/') ? 'video' : 'image', null, f.filename);
  });
  notifyMessage(job, req.user);
  done(req, res, job, 'success', null);
});

// Cliente compartilha a localização exata do imóvel
router.post('/:id/localizacao', (req, res) => {
  const job = loadJob(req, res);
  if (!job) return;
  if (!job.isClient || !isOpen(job)) return done(req, res, job, 'danger', 'Ação não permitida.');
  const u = req.user;
  const address = `${u.street}, ${u.number}${u.complement ? ' – ' + u.complement : ''} – ${u.neighborhood}, ${u.city}/${u.state} – CEP ${u.cep}`;
  const lat = Number(req.body.lat), lng = Number(req.body.lng);
  const meta = { address };
  if (Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180 && (lat || lng)) {
    meta.lat = +lat.toFixed(6); meta.lng = +lng.toFixed(6);
  }
  const note = h.str(req.body.note, 500).trim();
  tx(() => {
    addMessage(job.id, u.id, 'location', note || null, null, meta);
    run('UPDATE jobs SET address_shared = 1 WHERE id = ?', job.id);
  });
  notifyMessage(job, u);
  done(req, res, job, 'success', 'Localização compartilhada com o profissional.');
});

// Proposta de escopo e valor (prestador → cliente)
router.post('/:id/proposta', (req, res) => {
  const job = loadJob(req, res);
  if (!job) return;
  if (!job.isProvider || job.status !== 'negociacao') return done(req, res, job, 'danger', 'Só é possível enviar proposta durante a negociação.');
  const scope = h.str(req.body.scope, 2000).trim();
  const priceCents = h.parseMoney(req.body.price);
  const deadline = h.str(req.body.deadline, 120).trim();
  if (scope.length < 10 || !priceCents) return done(req, res, job, 'danger', `Informe o escopo (mín. 10 caracteres) e um valor válido (até ${h.money(h.MAX_MONEY_CENTS)}).`);
  tx(() => {
    // propostas pendentes anteriores ficam substituídas
    for (const m of all(`SELECT id, meta FROM messages WHERE job_id = ? AND type = 'proposal'`, job.id)) {
      const meta = JSON.parse(m.meta);
      if (meta.status === 'pendente') { meta.status = 'substituida'; run('UPDATE messages SET meta = ? WHERE id = ?', JSON.stringify(meta), m.id); }
    }
    addMessage(job.id, req.user.id, 'proposal', scope, null, { price_cents: priceCents, deadline, status: 'pendente' });
  });
  notify(job.client_id, `${req.user.name} enviou uma proposta de ${h.money(priceCents)} para "${job.title}"`, `/chamados/${job.id}`, job.id);
  done(req, res, job, 'success', 'Proposta enviada ao cliente.');
});

function loadProposal(job, msgId) {
  const m = one(`SELECT * FROM messages WHERE id = ? AND job_id = ? AND type = 'proposal'`, msgId, job.id);
  if (!m) return null;
  m.meta = JSON.parse(m.meta);
  return m.meta.status === 'pendente' ? m : null;
}

router.post('/:id/proposta/:msgId/aceitar', (req, res) => {
  const job = loadJob(req, res);
  if (!job) return;
  const p = job.isClient && job.status === 'negociacao' && loadProposal(job, req.params.msgId);
  if (!p) return done(req, res, job, 'danger', 'Proposta indisponível.');
  tx(() => {
    p.meta.status = 'aceita';
    run('UPDATE messages SET meta = ? WHERE id = ?', JSON.stringify(p.meta), p.id);
    run(`UPDATE jobs SET status = 'em_andamento', agreed_scope = ?, agreed_price_cents = ? WHERE id = ?`, p.body, p.meta.price_cents, job.id);
    addMessage(job.id, null, 'system', `${req.user.name} aceitou a proposta de ${h.money(p.meta.price_cents)}. Serviço acordado!`);
  });
  notify(job.provider_id, `${req.user.name} aceitou sua proposta para "${job.title}"`, `/chamados/${job.id}`, job.id);
  done(req, res, job, 'success', 'Proposta aceita! Combine os detalhes finais pelo chat.');
});

router.post('/:id/proposta/:msgId/recusar', (req, res) => {
  const job = loadJob(req, res);
  if (!job) return;
  const p = job.isClient && job.status === 'negociacao' && loadProposal(job, req.params.msgId);
  if (!p) return done(req, res, job, 'danger', 'Proposta indisponível.');
  tx(() => {
    p.meta.status = 'recusada';
    run('UPDATE messages SET meta = ? WHERE id = ?', JSON.stringify(p.meta), p.id);
    addMessage(job.id, null, 'system', `${req.user.name} recusou a proposta. A negociação continua.`);
  });
  notifyMessage(job, req.user);
  done(req, res, job, 'info', 'Proposta recusada. Você pode continuar negociando.');
});

// Prestador marca o serviço como concluído (com foto do resultado)
router.post('/:id/concluir', h.uploadChatMedia.single('photo'), (req, res) => {
  const job = loadJob(req, res);
  if (!job) return removeUploaded(req.file);
  if (!job.isProvider || job.status !== 'em_andamento') { removeUploaded(req.file); return done(req, res, job, 'danger', 'Ação não permitida.'); }
  if (!req.file || !req.file.mimetype.startsWith('image/')) {
    removeUploaded(req.file);
    return done(req, res, job, 'danger', 'Envie uma foto do resultado para marcar o serviço como concluído.');
  }
  const note = h.str(req.body.note, 1000).trim();
  tx(() => {
    run(`UPDATE jobs SET status = 'aguardando_confirmacao', completion_photo = ?, completion_note = ?,
         completion_requested_at = datetime('now') WHERE id = ?`, req.file.filename, note || null, job.id);
    addMessage(job.id, req.user.id, 'image', note || 'Foto do serviço finalizado', req.file.filename);
    addMessage(job.id, null, 'system', `${req.user.name} marcou o serviço como concluído. Cliente, inspecione o resultado e confirme.`);
  });
  notify(job.client_id, `${req.user.name} finalizou "${job.title}". Inspecione e confirme a conclusão.`, `/chamados/${job.id}`, job.id);
  done(req, res, job, 'success', 'Serviço marcado como concluído. Aguardando a confirmação do cliente.');
});

// Cliente confirma após inspeção
router.post('/:id/confirmar', (req, res) => {
  const job = loadJob(req, res);
  if (!job) return;
  if (!job.isClient || job.status !== 'aguardando_confirmacao') return done(req, res, job, 'danger', 'Ação não permitida.');
  tx(() => {
    run(`UPDATE jobs SET status = 'concluido', completed_at = datetime('now') WHERE id = ?`, job.id);
    addMessage(job.id, null, 'system', `${req.user.name} confirmou que o serviço foi concluído. Obrigado!`);
  });
  notify(job.provider_id, `${req.user.name} confirmou a conclusão de "${job.title}"`, `/chamados/${job.id}`, job.id);
  h.flash(req, 'success', 'Serviço concluído! Que tal avaliar o profissional?');
  res.redirect(`/chamados/${job.id}#avaliar`);
});

// Cliente pede ajustes (volta para "em andamento")
router.post('/:id/ajustes', (req, res) => {
  const job = loadJob(req, res);
  if (!job) return;
  if (!job.isClient || job.status !== 'aguardando_confirmacao') return done(req, res, job, 'danger', 'Ação não permitida.');
  const reason = h.str(req.body.reason, 1000).trim();
  if (reason.length < 5) return done(req, res, job, 'danger', 'Explique o que precisa ser ajustado.');
  tx(() => {
    run(`UPDATE jobs SET status = 'em_andamento', completion_requested_at = NULL WHERE id = ?`, job.id);
    addMessage(job.id, req.user.id, 'text', `Solicito ajustes: ${reason}`);
    addMessage(job.id, null, 'system', `${req.user.name} pediu ajustes antes de confirmar a conclusão.`);
  });
  notify(job.provider_id, `${req.user.name} pediu ajustes em "${job.title}"`, `/chamados/${job.id}`, job.id);
  done(req, res, job, 'info', 'Pedido de ajustes enviado ao profissional.');
});

router.post('/:id/cancelar', (req, res) => {
  const job = loadJob(req, res);
  if (!job) return;
  if (!(job.isClient || job.isProvider) || job.status !== 'negociacao') return done(req, res, job, 'danger', 'Só é possível cancelar durante a negociação.');
  tx(() => {
    run(`UPDATE jobs SET status = 'cancelado' WHERE id = ?`, job.id);
    addMessage(job.id, null, 'system', `${req.user.name} encerrou a negociação.`);
  });
  notify(job.otherId, `${req.user.name} encerrou a negociação de "${job.title}"`, `/chamados/${job.id}`, job.id);
  done(req, res, job, 'info', 'Negociação encerrada.');
});

// Avaliação final do cliente
router.post('/:id/avaliar', (req, res) => {
  const job = loadJob(req, res);
  if (!job) return;
  if (!job.isClient || job.status !== 'concluido') return done(req, res, job, 'danger', 'Só é possível avaliar serviços concluídos.');
  if (one('SELECT 1 FROM reviews WHERE job_id = ?', job.id)) return done(req, res, job, 'danger', 'Este serviço já foi avaliado.');
  const rating = Number(req.body.rating);
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) return done(req, res, job, 'danger', 'Escolha uma nota de 1 a 5 estrelas.');
  const comment = h.str(req.body.comment, 1500).trim();
  run('INSERT INTO reviews (job_id, client_id, provider_id, rating, comment) VALUES (?,?,?,?,?)',
    job.id, req.user.id, job.provider_id, rating, comment || null);
  notify(job.provider_id, `Você recebeu uma avaliação de ${rating} estrela${rating > 1 ? 's' : ''} de ${req.user.name}!`, `/prestador/${job.provider_id}#avaliacoes`, job.id);
  done(req, res, job, 'success', 'Obrigado pela avaliação! Ela já aparece no perfil público do profissional.');
});

module.exports = router;
