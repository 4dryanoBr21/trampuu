const router = require('express').Router();
const bcrypt = require('bcryptjs');
const { one, run } = require('../db');
const { flash, str, safePath: safeReturn } = require('../lib/helpers');

// ---------- Limite de tentativas (força bruta / criação em massa de contas) ----------
const attempts = new Map(); // chave -> { n, until }
const WINDOW_MS = 15 * 60 * 1000;
const REGISTER_LIMIT = Number(process.env.REGISTER_LIMIT) || 10; // cadastros por IP a cada 15 min
function tooMany(key, max) {
  const now = Date.now();
  const a = attempts.get(key);
  if (!a || a.until < now) return false;
  return a.n >= max;
}
function hit(key) {
  const now = Date.now();
  const a = attempts.get(key);
  if (!a || a.until < now) attempts.set(key, { n: 1, until: now + WINDOW_MS });
  else a.n++;
}
setInterval(() => {
  const now = Date.now();
  for (const [k, a] of attempts) if (a.until < now) attempts.delete(k);
}, WINDOW_MS).unref();

// Hash fictício: compara a senha mesmo quando o e-mail não existe (tempo de resposta uniforme)
const DUMMY_HASH = bcrypt.hashSync('senha-inexistente-' + Math.random(), 10);

router.get('/cadastro', (req, res) => {
  if (req.user) return res.redirect('/painel');
  const role = req.query.tipo === 'prestador' ? 'prestador' : 'cliente';
  res.render('auth/register', { title: 'Criar conta', role, values: {}, errors: [] });
});

router.post('/cadastro', (req, res, next) => {
  const name = str(req.body.name, 200).trim();
  const email = str(req.body.email, 254).trim().toLowerCase();
  const password = str(req.body.password, 1000);
  const password2 = str(req.body.password2, 1000);
  const role = req.body.role === 'prestador' ? 'prestador' : 'cliente';
  const values = { name, email, terms: Boolean(req.body.terms) };
  if (tooMany('reg:' + req.ip, REGISTER_LIMIT)) {
    return res.status(429).render('auth/register', { title: 'Criar conta', role, values, errors: ['Muitos cadastros a partir desta rede. Tente novamente mais tarde.'] });
  }
  const errors = [];
  if (name.length < 3 || name.length > 120) errors.push('Informe seu nome completo.');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) errors.push('E-mail inválido.');
  if (password.length < 8) errors.push('A senha deve ter pelo menos 8 caracteres.');
  else if (Buffer.byteLength(password) > 72) errors.push('A senha deve ter no máximo 72 caracteres.');
  if (password !== password2) errors.push('As senhas não conferem.');
  if (!req.body.terms) errors.push('É preciso aceitar os termos de uso.');
  if (one('SELECT 1 FROM users WHERE email = ?', email)) errors.push('Este e-mail já está cadastrado.');
  if (errors.length) {
    return res.status(422).render('auth/register', { title: 'Criar conta', role, values, errors });
  }
  let info;
  try {
    info = run('INSERT INTO users (role, name, email, password_hash) VALUES (?,?,?,?)',
      role, name, email, bcrypt.hashSync(password, 10));
  } catch (e) {
    if (/UNIQUE/.test(e.message)) {
      return res.status(422).render('auth/register', { title: 'Criar conta', role, values, errors: ['Este e-mail já está cadastrado.'] });
    }
    return next(e);
  }
  hit('reg:' + req.ip);
  const returnTo = safeReturn(req.session.returnTo);
  req.session.regenerate(err => {
    if (err) return next(err);
    req.session.userId = Number(info.lastInsertRowid);
    req.session.authAt = Date.now();
    if (role === 'cliente') {
      flash(req, 'success', 'Conta criada! Encontre um profissional e solicite seu orçamento.');
      return res.redirect(returnTo || '/buscar');
    }
    req.session.afterOnboarding = returnTo;
    flash(req, 'success', 'Conta criada! Complete seu perfil, cadastre sua chave PIX e envie seus documentos.');
    res.redirect('/conta/perfil');
  });
});

router.get('/entrar', (req, res) => {
  if (req.user) return res.redirect('/painel');
  res.render('auth/login', { title: 'Entrar', email: '', error: null });
});

router.post('/entrar', (req, res, next) => {
  const email = str(req.body.email, 254).trim().toLowerCase();
  const keys = ['ip:' + req.ip, 'email:' + email];
  if (tooMany(keys[0], 30) || tooMany(keys[1], 8)) {
    return res.status(429).render('auth/login', { title: 'Entrar', email, error: 'Muitas tentativas. Aguarde alguns minutos e tente novamente.' });
  }
  const user = one('SELECT * FROM users WHERE email = ? AND deleted_at IS NULL', email);
  const ok = bcrypt.compareSync(str(req.body.password, 1000), user ? user.password_hash : DUMMY_HASH);
  if (!user || !ok) {
    keys.forEach(hit);
    return res.status(401).render('auth/login', { title: 'Entrar', email, error: 'E-mail ou senha incorretos.' });
  }
  attempts.delete(keys[1]);
  const returnTo = safeReturn(req.session.returnTo);
  req.session.regenerate(err => {
    if (err) return next(err);
    req.session.userId = user.id;
    req.session.authAt = Date.now();
    res.redirect(returnTo || (user.role === 'admin' ? '/admin' : '/painel'));
  });
});

router.post('/sair', (req, res) => {
  req.session.destroy(() => res.redirect('/'));
});

module.exports = router;
