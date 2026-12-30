// Arquivos privados: só são entregues a quem tem permissão.
const router = require('express').Router();
const path = require('path');
const { one } = require('../db');
const { requireAuth, PRIVATE_DIR } = require('../lib/helpers');

router.use(requireAuth);

function send(res, filename) {
  if (!filename || filename.includes('/') || filename.includes('..')) return res.sendStatus(404);
  res.set('Cache-Control', 'private, max-age=3600');
  // imagens/vídeos enviados por usuários nunca executam nada; PDFs ficam fora do sandbox (o leitor de PDF do navegador não abre nele)
  if (!filename.endsWith('.pdf')) res.set('Content-Security-Policy', "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'; sandbox");
  res.sendFile(path.join(PRIVATE_DIR, filename), err => { if (err && !res.headersSent) res.sendStatus(404); });
}

// Mídia do chat: apenas participantes do chamado (ou admin)
router.get('/mensagem/:id', (req, res) => {
  const m = one(`SELECT m.file, j.client_id, j.provider_id FROM messages m JOIN jobs j ON j.id = m.job_id WHERE m.id = ?`, req.params.id);
  if (!m || ![m.client_id, m.provider_id].includes(req.user.id) && req.user.role !== 'admin') return res.sendStatus(404);
  send(res, m.file);
});

// Foto de conclusão do serviço: participantes (ou admin)
router.get('/conclusao/:jobId', (req, res) => {
  const j = one('SELECT completion_photo, client_id, provider_id FROM jobs WHERE id = ?', req.params.jobId);
  if (!j || ![j.client_id, j.provider_id].includes(req.user.id) && req.user.role !== 'admin') return res.sendStatus(404);
  send(res, j.completion_photo);
});

// Comprovante do pagamento de um serviço: cliente que pagou ou admin
router.get('/pagamento/:id', (req, res) => {
  const p = one('SELECT client_id, receipt_file FROM job_payments WHERE id = ?', req.params.id);
  if (!p || (p.client_id !== req.user.id && req.user.role !== 'admin')) return res.sendStatus(404);
  send(res, p.receipt_file);
});

// Comprovante do repasse ao profissional: profissional ou admin
router.get('/repasse/:id', (req, res) => {
  const p = one('SELECT provider_id, payout_receipt_file FROM job_payments WHERE id = ?', req.params.id);
  if (!p || (p.provider_id !== req.user.id && req.user.role !== 'admin')) return res.sendStatus(404);
  send(res, p.payout_receipt_file);
});

// Documentos de verificação: apenas o próprio usuário ou admin
router.get('/documento/:userId/:field', (req, res) => {
  const fields = ['doc_cpf', 'doc_antecedentes', 'doc_selfie'];
  if (!fields.includes(req.params.field)) return res.sendStatus(404);
  if (Number(req.params.userId) !== req.user.id && req.user.role !== 'admin') return res.sendStatus(404);
  const u = one(`SELECT ${req.params.field} AS file FROM users WHERE id = ?`, req.params.userId);
  send(res, u?.file);
});

module.exports = router;
