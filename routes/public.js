const router = require('express').Router();
const { one, all, hasPaidFee, providerStats, providerCategories, providerNeighborhoods } = require('../db');

// Consulta base: apenas prestadores verificados e com perfil mínimo completo
const PROVIDER_SELECT = `
  SELECT u.id, u.name, u.avatar, u.bio, u.years_experience, u.city, u.created_at,
         COALESCE(r.avg, 0) AS rating, COALESCE(r.total, 0) AS reviews,
         (SELECT GROUP_CONCAT(c.name, ' · ') FROM provider_categories pc JOIN categories c ON c.id = pc.category_id WHERE pc.user_id = u.id) AS categories,
         (SELECT GROUP_CONCAT(neighborhood, ', ') FROM provider_neighborhoods WHERE user_id = u.id) AS neighborhoods,
         (SELECT COUNT(*) FROM jobs j WHERE j.provider_id = u.id AND j.status = 'concluido') AS jobs_done
  FROM users u
  LEFT JOIN (SELECT provider_id, ROUND(AVG(rating),1) AS avg, COUNT(*) AS total FROM reviews GROUP BY provider_id) r
         ON r.provider_id = u.id
  WHERE u.role = 'prestador' AND u.verification_status = 'aprovado'
    AND EXISTS (SELECT 1 FROM payments pay WHERE pay.user_id = u.id AND pay.status = 'aprovado')
    AND EXISTS (SELECT 1 FROM provider_categories WHERE user_id = u.id)`;

router.get('/', (req, res) => {
  const categories = all(`
    SELECT c.*, (SELECT COUNT(*) FROM provider_categories pc JOIN users u ON u.id = pc.user_id
                 WHERE pc.category_id = c.id AND u.verification_status = 'aprovado' AND EXISTS (SELECT 1 FROM payments pay WHERE pay.user_id = u.id AND pay.status = 'aprovado')) AS providers
    FROM categories c ORDER BY providers DESC, c.name`);
  const featured = all(`${PROVIDER_SELECT} ORDER BY rating DESC, reviews DESC LIMIT 6`);
  const latestReviews = all(`
    SELECT r.*, c.name AS client_name, p.name AS provider_name, p.id AS provider_id
    FROM reviews r JOIN users c ON c.id = r.client_id JOIN users p ON p.id = r.provider_id
    WHERE r.comment IS NOT NULL AND r.comment <> '' ORDER BY r.created_at DESC LIMIT 3`);
  res.render('home', { title: 'Mão de obra de confiança perto de você', categories, featured, latestReviews });
});

router.get('/buscar', (req, res) => {
  const { q = '', categoria = '', bairro = '', nota = '', ordem = 'avaliacao' } = req.query;
  const where = [];
  const params = [];
  if (q.trim()) {
    where.push(`(u.name LIKE ? OR u.bio LIKE ? OR EXISTS (
      SELECT 1 FROM provider_categories pc JOIN categories c ON c.id = pc.category_id
      WHERE pc.user_id = u.id AND c.name LIKE ?))`);
    const like = `%${q.trim()}%`;
    params.push(like, like, like);
  }
  if (categoria) {
    where.push(`EXISTS (SELECT 1 FROM provider_categories pc JOIN categories c ON c.id = pc.category_id
                        WHERE pc.user_id = u.id AND c.slug = ?)`);
    params.push(categoria);
  }
  if (bairro.trim()) {
    where.push('EXISTS (SELECT 1 FROM provider_neighborhoods WHERE user_id = u.id AND neighborhood LIKE ?)');
    params.push(`%${bairro.trim()}%`);
  }
  if (Number(nota) > 0) {
    where.push('COALESCE(r.avg, 0) >= ?');
    params.push(Number(nota));
  }
  const orderBy = {
    avaliacao: 'rating DESC, reviews DESC',
    avaliacoes: 'reviews DESC, rating DESC',
    servicos: 'jobs_done DESC',
    recentes: 'u.created_at DESC',
  }[ordem] || 'rating DESC, reviews DESC';

  const sql = `${PROVIDER_SELECT} ${where.length ? 'AND ' + where.join(' AND ') : ''} ORDER BY ${orderBy}`;
  const providers = all(sql, ...params);
  const category = categoria ? one('SELECT * FROM categories WHERE slug = ?', categoria) : null;
  const hoods = all('SELECT DISTINCT neighborhood FROM provider_neighborhoods ORDER BY neighborhood').map(r => r.neighborhood);
  res.render('search', {
    title: category ? category.name : 'Buscar profissionais',
    providers, category, hoods, query: { q, categoria, bairro, nota, ordem },
  });
});

router.get('/prestador/:id', (req, res) => {
  const provider = one(`SELECT * FROM users WHERE id = ? AND role = 'prestador' AND deleted_at IS NULL`, req.params.id);
  const isOwner = req.user && provider && req.user.id === provider.id;
  const isAdmin = req.user?.role === 'admin';
  const visible = provider && provider.verification_status === 'aprovado' && hasPaidFee(provider.id);
  if (!provider || (!visible && !isOwner && !isAdmin)) {
    return res.status(404).render('error', { title: 'Profissional não encontrado', message: 'Este perfil não existe ou ainda não foi verificado.' });
  }
  const stats = providerStats(provider.id);
  const distribution = [5, 4, 3, 2, 1].map(star => ({
    star,
    n: one('SELECT COUNT(*) AS n FROM reviews WHERE provider_id = ? AND rating = ?', provider.id, star).n,
  }));
  res.render('provider', {
    title: provider.name,
    provider,
    isOwner,
    stats,
    distribution,
    jobsDone: one(`SELECT COUNT(*) AS n FROM jobs WHERE provider_id = ? AND status = 'concluido'`, provider.id).n,
    categories: providerCategories(provider.id),
    neighborhoods: providerNeighborhoods(provider.id),
    portfolio: all('SELECT * FROM portfolio_items WHERE provider_id = ? ORDER BY created_at DESC', provider.id),
    reviews: all(`SELECT r.*, u.name AS client_name, u.neighborhood AS client_neighborhood, j.title AS job_title
                  FROM reviews r JOIN users u ON u.id = r.client_id JOIN jobs j ON j.id = r.job_id
                  WHERE r.provider_id = ? ORDER BY r.created_at DESC`, provider.id),
  });
});

router.get('/como-funciona', (req, res) => res.render('how', { title: 'Como funciona' }));

module.exports = router;
