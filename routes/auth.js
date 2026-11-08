const router = require('express').Router();
const bcrypt = require('bcryptjs');
const { one, run } = require('../db');
const { flash } = require('../lib/helpers');

function safeReturn(url) {
  return typeof url === 'string' && url.startsWith('/') && !url.startsWith('//') ? url : null;
}

router.get('/cadastro', (req, res) => {
  if (req.user) return res.redirect('/painel');
  const role = req.query.tipo === 'prestador' ? 'prestador' : 'cliente';
  res.render('auth/register', { title: 'Criar conta', role, values: {}, errors: [] });
});

router.post('/cadastro', (req, res) => {
  const { name = '', email = '', password = '', password2 = '', terms } = req.body;
  const role = req.body.role === 'prestador' ? 'prestador' : 'cliente';
  const errors = [];
  if (name.trim().length < 3) errors.push('Informe seu nome completo.');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) errors.push('E-mail inválido.');
  if (password.length < 8) errors.push('A senha deve ter pelo menos 8 caracteres.');
  if (password !== password2) errors.push('As senhas não conferem.');
  if (!terms) errors.push('É preciso aceitar os termos de uso.');
  if (one('SELECT 1 FROM users WHERE email = ?', email.trim().toLowerCase())) errors.push('Este e-mail já está cadastrado.');
  if (errors.length) {
    return res.status(422).render('auth/register', { title: 'Criar conta', role, values: req.body, errors });
  }
  const info = run('INSERT INTO users (role, name, email, password_hash) VALUES (?,?,?,?)',
    role, name.trim(), email.trim().toLowerCase(), bcrypt.hashSync(password, 10));
  const returnTo = safeReturn(req.session.returnTo);
  req.session.regenerate(() => {
    req.session.userId = Number(info.lastInsertRowid);
    req.session.authAt = Date.now();
    req.session.afterOnboarding = returnTo;
    flash(req, 'success', 'Conta criada! Para liberar o acesso, pague a taxa única de inscrição via PIX.');
    res.redirect('/conta/pagamento');
  });
});

router.get('/entrar', (req, res) => {
  if (req.user) return res.redirect('/painel');
  res.render('auth/login', { title: 'Entrar', email: '', error: null });
});

router.post('/entrar', (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  const user = one('SELECT * FROM users WHERE email = ?', email);
  if (!user || !bcrypt.compareSync(String(req.body.password || ''), user.password_hash)) {
    return res.status(401).render('auth/login', { title: 'Entrar', email, error: 'E-mail ou senha incorretos.' });
  }
  const returnTo = safeReturn(req.session.returnTo);
  req.session.regenerate(() => {
    req.session.userId = user.id;
    req.session.authAt = Date.now();
    res.redirect(returnTo || (user.role === 'admin' ? '/admin' : '/painel'));
  });
});

router.post('/sair', (req, res) => {
  req.session.destroy(() => res.redirect('/'));
});

module.exports = router;
