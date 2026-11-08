const path = require('path');
const crypto = require('crypto');
const express = require('express');
const session = require('express-session');
const { db, one, all, hasPaidFee } = require('./db');
const SQLiteStore = require('./lib/session-store');
const h = require('./lib/helpers');

const app = express();
const PORT = process.env.PORT || 3000;
const IS_PROD = process.env.NODE_ENV === 'production';
app.locals.APP_NAME = process.env.APP_NAME || 'Trampuu';

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.disable('x-powered-by');
// O ngrok (no mesmo processo via `npm run share` ou no container ao lado, no Docker) é o único proxy:
// só confiamos em X-Forwarded-* vindos de loopback/rede privada — de fora, o IP real não pode ser forjado.
app.set('trust proxy', 'loopback, uniquelocal');
app.set('query parser', 'simple'); // sem objetos aninhados na querystring (?a[b]=c)

// Cabeçalhos básicos de segurança
const CSP = [
  "default-src 'self'",
  "script-src 'self'",                       // sem scripts inline (bloqueia XSS por atributos on*)
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com",
  "img-src 'self' data: blob:",
  "media-src 'self' blob:",
  "connect-src 'self' https://viacep.com.br",
  "frame-src https://www.openstreetmap.org",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');
app.use((req, res, next) => {
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('X-Frame-Options', 'DENY');
  res.set('Referrer-Policy', 'same-origin');
  res.set('Content-Security-Policy', CSP);
  res.set('Cross-Origin-Opener-Policy', 'same-origin');
  res.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=(self)');
  if (req.secure) res.set('Strict-Transport-Security', 'max-age=15552000; includeSubDomains');
  next();
});

app.use(express.urlencoded({ extended: false, limit: '1mb', parameterLimit: 200 }));

// Campos repetidos (?q=a&q=b) chegam como array e quebravam validações com .trim()/.length.
// Só campos que são realmente múltiplos permanecem como lista.
const MULTI_FIELDS = new Set(['categories']);
function flatten(obj) {
  for (const k of Object.keys(obj || {})) {
    if (Array.isArray(obj[k]) && !MULTI_FIELDS.has(k)) obj[k] = obj[k][0];
  }
}
app.use((req, res, next) => { flatten(req.query); flatten(req.body); next(); });
app.use('/static', express.static(path.join(__dirname, 'public')));
// Imagens enviadas por usuários: servidas com CSP "sandbox" (nada nelas pode executar código no site)
const UPLOAD_HEADERS = res => res.set('Content-Security-Policy', "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox");
app.use('/uploads', express.static(h.PUBLIC_DIR, { maxAge: '7d', dotfiles: 'deny', index: false, setHeaders: UPLOAD_HEADERS }));
app.use('/vendor/bootstrap', express.static(path.join(__dirname, 'node_modules/bootstrap/dist')));
app.use('/vendor/icons', express.static(path.join(__dirname, 'node_modules/bootstrap-icons/font')));

if ((IS_PROD || process.env.NGROK === '1') && !process.env.SESSION_SECRET) {
  console.warn('[aviso] SESSION_SECRET não definido: as sessões serão invalidadas a cada reinício.');
}

app.use(session({
  name: 'sid',
  store: new SQLiteStore(),
  secret: process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex'),
  resave: false,
  saveUninitialized: false,
  // SameSite=lax impede que outros sites façam POSTs autenticados (proteção CSRF)
  // secure 'auto': cookie só via HTTPS quando a requisição chegou pelo túnel HTTPS do ngrok, mas segue funcionando em http://localhost
  cookie: { httpOnly: true, sameSite: 'lax', secure: 'auto', maxAge: 1000 * 60 * 60 * 24 * 7 },
}));

// Proteção CSRF adicional ao SameSite: requisições que alteram estado precisam vir do próprio site
app.use((req, res, next) => {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  const source = req.get('origin') || req.get('referer');
  if (!source) return next(); // navegadores antigos/clientes sem cabeçalho: o cookie SameSite=lax segue protegendo
  let host = null;
  try { host = new URL(source).host; } catch { /* inválido */ }
  if (host && host === req.get('host')) return next();
  res.status(403).render('error', { title: 'Requisição bloqueada', message: 'Origem da requisição não permitida.', user: null, flash: null, path: req.path, h, unreadNotifications: 0, allCategories: [] });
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
// O roteamento do Express não diferencia maiúsculas/minúsculas (/CONTA/painel cai em /conta/painel),
// então o caminho é normalizado antes da checagem para impedir o desvio do bloqueio.
const FEE_ALLOWED = ['/conta/pagamento', '/conta/excluir', '/conta/senha'];
app.use((req, res, next) => {
  if (!req.user || req.user.paid) return next();
  const p = req.path.toLowerCase().replace(/\/{2,}/g, '/');
  if (/^\/(conta|chamados)(\/|$)/.test(p) && !FEE_ALLOWED.some(a => p === a || p.startsWith(a + '/'))) {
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
  // Erros do multer (campo inesperado, arquivos demais, tamanho) são erros do cliente, não do servidor
  const multerError = err.name === 'MulterError';
  const status = err.status || err.statusCode || (err.code === 'LIMIT_FILE_SIZE' ? 413 : multerError ? 400 : 500);
  if (status >= 500) console.error(err);
  const message = err.code === 'LIMIT_FILE_SIZE' ? 'Arquivo muito grande.'
    : multerError ? 'Envio de arquivos inválido.'
    : status < 500 ? String(err.message || 'Requisição inválida.').slice(0, 300) : 'Ocorreu um erro inesperado. Tente novamente.';
  if (req.xhr || req.get('accept')?.includes('application/json')) return res.status(status).json({ error: message });
  res.status(status).render('error', { title: 'Erro', message });
});

// Padrão 127.0.0.1: o app não fica exposto na rede local, só pelo túnel ngrok. No Docker, HOST=0.0.0.0.
const HOST = process.env.HOST || '127.0.0.1';
const server = app.listen(PORT, HOST, async () => {
  console.log(`${app.locals.APP_NAME} rodando em http://localhost:${PORT}`);
  if (process.env.NGROK === '1') await startTunnel();
});

// Desligamento gracioso (o Docker envia SIGTERM ao parar/reiniciar o container):
// termina as requisições em andamento e fecha o SQLite (checkpoint do WAL).
function shutdown(signal) {
  console.log(`[${signal}] encerrando...`);
  server.close(() => {
    try { db.close(); } catch { /* já fechado */ }
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 10000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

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
