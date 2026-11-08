const path = require('path');
const crypto = require('crypto');
const express = require('express');
const session = require('express-session');
const { one, all, hasPaidFee } = require('./db');
const h = require('./lib/helpers');

const app = express();
const PORT = process.env.PORT || 3000;
app.locals.APP_NAME = process.env.APP_NAME || 'Trampuu';

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.disable('x-powered-by');
app.set('trust proxy', 1); // ngrok/proxy reverso

app.use(express.urlencoded({ extended: false, limit: '1mb' }));
app.use(express.json({ limit: '1mb' }));
app.use('/static', express.static(path.join(__dirname, 'public')));
app.use('/uploads', express.static(h.PUBLIC_DIR, { maxAge: '7d' }));
app.use('/vendor/bootstrap', express.static(path.join(__dirname, 'node_modules/bootstrap/dist')));
app.use('/vendor/icons', express.static(path.join(__dirname, 'node_modules/bootstrap-icons/font')));

app.use(session({
  name: 'sid',
  secret: process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex'),
  resave: false,
  saveUninitialized: false,
  // SameSite=lax impede que outros sites façam POSTs autenticados (proteção CSRF)
  cookie: { httpOnly: true, sameSite: 'lax', maxAge: 1000 * 60 * 60 * 24 * 7 },
}));

// Cabeçalhos básicos de segurança
app.use((req, res, next) => {
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('X-Frame-Options', 'DENY');
  res.set('Referrer-Policy', 'same-origin');
  next();
});

// Usuário atual, flash e helpers disponíveis em todas as views
app.use((req, res, next) => {
  req.user = h.currentUser(req.session.userId);
  // sessão aberta antes da última troca de senha é encerrada
  if (req.user?.password_changed_at && (req.session.authAt || 0) < req.user.password_changed_at) req.user = null;
  if (req.session.userId && !req.user) delete req.session.userId;
  if (req.user) req.user.paid = req.user.role === 'admin' || hasPaidFee(req.user.id);
  res.locals.user = req.user;
  res.locals.flash = req.session.flash;
  delete req.session.flash;
  res.locals.path = req.path;
  res.locals.h = h;
  res.locals.unreadNotifications = req.user
    ? one('SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND read_at IS NULL', req.user.id).n
    : 0;
  res.locals.allCategories = all('SELECT * FROM categories ORDER BY name');
  next();
});

// Taxa de inscrição: até o pagamento ser validado pelo admin, as áreas internas ficam bloqueadas
const FEE_ALLOWED = ['/conta/pagamento', '/conta/excluir', '/conta/senha'];
app.use((req, res, next) => {
  if (!req.user || req.user.paid) return next();
  if (/^\/(conta|chamados)(\/|$)/.test(req.path) && !FEE_ALLOWED.some(p => req.path.startsWith(p))) {
    if (req.method === 'GET') return res.redirect('/conta/pagamento');
    return res.status(402).render('error', { title: 'Taxa pendente', message: 'Pague a taxa de inscrição para liberar esta função.' });
  }
  next();
});

app.get('/painel', (req, res) => res.redirect('/conta/painel'));
app.use('/', require('./routes/public'));
app.use('/', require('./routes/auth'));
app.use('/conta', require('./routes/account'));
app.use('/chamados', require('./routes/jobs'));
app.use('/notificacoes', require('./routes/notifications'));
app.use('/arquivos', require('./routes/files'));
app.use('/admin', require('./routes/admin'));

app.use((req, res) => {
  res.status(404).render('error', { title: 'Página não encontrada', message: 'O endereço acessado não existe.' });
});

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  const status = err.status || (err.code === 'LIMIT_FILE_SIZE' ? 413 : 500);
  if (status >= 500) console.error(err);
  const message = err.code === 'LIMIT_FILE_SIZE' ? 'Arquivo muito grande.'
    : status < 500 ? err.message : 'Ocorreu um erro inesperado. Tente novamente.';
  if (req.xhr || req.get('accept')?.includes('application/json')) return res.status(status).json({ error: message });
  res.status(status).render('error', { title: 'Erro', message });
});

app.listen(PORT, async () => {
  console.log(`${app.locals.APP_NAME} rodando em http://localhost:${PORT}`);
  if (process.env.NGROK === '1') await startTunnel();
});

// ---------- Acesso externo via ngrok (npm run share) ----------
async function startTunnel() {
  if (!process.env.NGROK_AUTHTOKEN) {
    console.error('[ngrok] Defina NGROK_AUTHTOKEN no arquivo .env (https://dashboard.ngrok.com/get-started/your-authtoken).');
    return;
  }
  try {
    const ngrok = require('@ngrok/ngrok');
    const listener = await ngrok.forward({
      addr: Number(PORT),
      authtoken: process.env.NGROK_AUTHTOKEN,
      ...(process.env.NGROK_DOMAIN ? { domain: process.env.NGROK_DOMAIN } : {}),
    });
    app.locals.PUBLIC_URL = listener.url();
    console.log(`[ngrok] Acesso externo ativo: ${listener.url()}`);
  } catch (err) {
    console.error('[ngrok] Falha ao abrir o túnel:', err.message);
  }
}
