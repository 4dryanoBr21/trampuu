const router = require('express').Router();
const { one, all, run } = require('../db');
const { requireAuth } = require('../lib/helpers');

router.use(requireAuth);

router.get('/', (req, res) => {
  const items = all('SELECT * FROM notifications WHERE user_id = ? ORDER BY id DESC LIMIT 100', req.user.id);
  res.render('notifications', { title: 'Notificações', items });
});

// contador para atualização do sino no navbar
router.get('/contador', (req, res) => {
  res.json({ unread: one('SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND read_at IS NULL', req.user.id).n });
});

router.get('/:id/abrir', (req, res) => {
  const n = one('SELECT * FROM notifications WHERE id = ? AND user_id = ?', req.params.id, req.user.id);
  if (!n) return res.redirect('/notificacoes');
  run(`UPDATE notifications SET read_at = datetime('now') WHERE id = ?`, n.id);
  res.redirect(n.link && n.link.startsWith('/') ? n.link : '/notificacoes');
});

router.post('/ler-todas', (req, res) => {
  run(`UPDATE notifications SET read_at = datetime('now') WHERE user_id = ? AND read_at IS NULL`, req.user.id);
  res.redirect('/notificacoes');
});

module.exports = router;
