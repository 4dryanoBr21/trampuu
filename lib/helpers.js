const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const multer = require('multer');
const { one, all, providerCategories, providerNeighborhoods } = require('../db');

// ---------- Uploads ----------
// UPLOADS_DIR permite trocar a pasta dos uploads (ex.: testes usam uma pasta temporária)
const UPLOADS = process.env.UPLOADS_DIR || path.join(__dirname, '..', 'uploads');
const PUBLIC_DIR = path.join(UPLOADS, 'public');   // avatares e portfólio (servidos estaticamente)
const PRIVATE_DIR = path.join(UPLOADS, 'private'); // documentos e mídias do chat (servidos com autorização)
fs.mkdirSync(PUBLIC_DIR, { recursive: true });
fs.mkdirSync(PRIVATE_DIR, { recursive: true });

const EXT = {
  'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif',
  'video/mp4': '.mp4', 'video/webm': '.webm', 'video/quicktime': '.mov',
  'application/pdf': '.pdf',
};

// Assinatura (primeiros bytes) de cada tipo aceito. O "mimetype" do multer vem do navegador e pode
// ser forjado: sem esta checagem, qualquer arquivo (HTML, executável...) era aceito como imagem/PDF.
const SIGNATURES = {
  'image/jpeg': b => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  'image/png': b => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  'image/gif': b => /^GIF8[79]a/.test(b.toString('latin1', 0, 6)),
  'image/webp': b => b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP',
  'application/pdf': b => b.toString('latin1', 0, 5) === '%PDF-',
  'video/mp4': b => b.toString('latin1', 4, 8) === 'ftyp',
  'video/quicktime': b => ['ftyp', 'moov', 'mdat', 'wide', 'free', 'skip'].includes(b.toString('latin1', 4, 8)),
  'video/webm': b => b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3,
};

function contentMatches(file) {
  const check = SIGNATURES[file.mimetype];
  if (!check) return false;
  let fd;
  try {
    fd = fs.openSync(file.path, 'r');
    const buf = Buffer.alloc(16);
    const n = fs.readSync(fd, buf, 0, 16, 0);
    return n >= 8 && check(buf);
  } catch { return false; } finally { if (fd !== undefined) fs.closeSync(fd); }
}

function uploadedFiles(req) {
  if (req.file) return [req.file];
  if (Array.isArray(req.files)) return req.files;
  return Object.values(req.files || {}).flat();
}

function makeUpload(dir, allowed, maxMb = 25) {
  const m = multer({
    storage: multer.diskStorage({
      destination: dir,
      filename: (req, file, cb) => cb(null, crypto.randomBytes(16).toString('hex') + EXT[file.mimetype]),
    }),
    limits: { fileSize: maxMb * 1024 * 1024, files: 10, fields: 50, fieldSize: 64 * 1024 },
    fileFilter: (req, file, cb) => {
      if (allowed.includes(file.mimetype)) return cb(null, true);
      const err = new Error('Tipo de arquivo não permitido: ' + file.originalname);
      err.status = 400;
      cb(err);
    },
  });
  // Depois do upload, confere o conteúdo real; se algum arquivo não bater, todos são descartados
  const verified = mw => (req, res, next) => mw(req, res, err => {
    if (err) return next(err);
    const files = uploadedFiles(req);
    const bad = files.find(f => !contentMatches(f));
    if (!bad) return next();
    files.forEach(f => fs.rm(f.path, { force: true }, () => {}));
    req.file = undefined; req.files = undefined;
    const e = new Error('Arquivo inválido ou corrompido: ' + bad.originalname);
    e.status = 400;
    next(e);
  });
  return {
    single: name => verified(m.single(name)),
    array: (name, max) => verified(m.array(name, max)),
    fields: list => verified(m.fields(list)),
  };
}

const IMAGES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
const VIDEOS = ['video/mp4', 'video/webm', 'video/quicktime'];

const uploadPublicImage = makeUpload(PUBLIC_DIR, IMAGES, 8);
const uploadDocs = makeUpload(PRIVATE_DIR, [...IMAGES, 'application/pdf'], 10);
const uploadChatMedia = makeUpload(PRIVATE_DIR, [...IMAGES, ...VIDEOS], 50);

// ---------- Autenticação ----------
function requireAuth(req, res, next) {
  if (req.user) return next();
  req.session.returnTo = req.originalUrl;
  req.session.flash = { type: 'warning', msg: 'Entre ou crie sua conta para continuar.' };
  res.redirect('/entrar');
}

const requireRole = (...roles) => (req, res, next) => {
  if (!req.user) return requireAuth(req, res, next);
  if (roles.includes(req.user.role)) return next();
  res.status(403).render('error', { title: 'Acesso negado', message: 'Você não tem permissão para acessar esta página.' });
};

function flash(req, type, msg) { req.session.flash = { type, msg }; }

// ---------- Validações ----------
function onlyDigits(s) { return String(s || '').replace(/\D/g, ''); }

function isValidCPF(value) {
  const cpf = onlyDigits(value);
  if (cpf.length !== 11 || /^(\d)\1{10}$/.test(cpf)) return false;
  for (let t = 9; t < 11; t++) {
    let sum = 0;
    for (let i = 0; i < t; i++) sum += Number(cpf[i]) * (t + 1 - i);
    const digit = ((sum * 10) % 11) % 10;
    if (digit !== Number(cpf[t])) return false;
  }
  return true;
}

function maskCPF(cpf) {
  const d = onlyDigits(cpf);
  return d.length === 11 ? `***.${d.slice(3, 6)}.***-${d.slice(9)}` : '';
}

// ---------- Requisitos de perfil (gates de segurança) ----------
// Retorna lista de pendências. Lista vazia = pode operar na plataforma.
// Clientes não têm pendências: basta criar a conta para contatar profissionais.
function pendingRequirements(user) {
  const p = [];
  if (!user) return ['login'];
  if (user.role !== 'prestador') return p;
  if (!user.phone) p.push({ key: 'phone', label: 'Informar telefone', link: '/conta/perfil' });
  if (!user.avatar) p.push({ key: 'avatar', label: 'Adicionar foto de perfil', link: '/conta/perfil' });
  if (!providerCategories(user.id).length) p.push({ key: 'cats', label: 'Escolher áreas de atuação', link: '/conta/perfil' });
  if (!providerNeighborhoods(user.id).length) p.push({ key: 'hoods', label: 'Informar bairros atendidos', link: '/conta/perfil' });
  if (!user.pix_key) p.push({ key: 'pix', label: 'Cadastrar chave PIX para receber pelos serviços', link: '/conta/pix' });
  if (user.verification_status === 'nao_enviado' || user.verification_status === 'rejeitado')
    p.push({ key: 'docs', label: 'Enviar documentos para verificação', link: '/conta/verificacao' });
  else if (user.verification_status === 'em_analise')
    p.push({ key: 'docs_wait', label: 'Aguardar aprovação dos documentos', link: '/conta/verificacao' });
  return p;
}

// ---------- Taxa da plataforma (por serviço) ----------
const FEE_PERCENT = 5; // cobrada do cliente sobre o valor do serviço
function platformFee(serviceCents) { return Math.round(serviceCents * FEE_PERCENT / 100); }
function priceBreakdown(serviceCents) {
  const fee = platformFee(serviceCents);
  return { service: serviceCents, fee, total: serviceCents + fee };
}

// ---------- Formatação ----------
function money(cents) {
  if (cents == null) return '—';
  return (cents / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
}

const MAX_MONEY_CENTS = 100_000_000; // R$ 1.000.000,00 — evita valores absurdos/overflow

function parseMoney(input) {
  // aceita "R$ 1.234,56", "1.500" (ponto de milhar), "1234,56", "1234.56", "350"; recusa o resto ("1e5", "-5", "12abc")
  let s = String(input ?? '').trim().replace(/^R\$\s*/i, '').replace(/\s+/g, '');
  if (/^\d{1,3}(\.\d{3})+(,\d{1,2})?$/.test(s)) s = s.replace(/\./g, '').replace(',', '.');
  else if (/^\d+,\d{1,2}$/.test(s)) s = s.replace(',', '.');
  else if (!/^\d+(\.\d{1,2})?$/.test(s)) return null;
  const n = Math.round(Number(s) * 100);
  return Number.isSafeInteger(n) && n > 0 && n <= MAX_MONEY_CENTS ? n : null;
}

// Converte valores vindos de formulário/querystring (que podem chegar como array/objeto) em texto
function str(v, max = 10000) {
  if (Array.isArray(v)) v = v[0];
  return typeof v === 'string' ? v.slice(0, max) : (typeof v === 'number' ? String(v) : '');
}

// Aceita apenas caminhos internos ("/x"), recusando "//host" e "/\\host" (open redirect)
function safePath(url) {
  return typeof url === 'string' && /^\/(?![\/\\])/.test(url) && !/[\u0000-\u001f\\]/.test(url) ? url : null;
}

// Volta para a página anterior somente se ela for do próprio site
function backUrl(req, fallback) {
  const ref = req.get('Referrer');
  if (!ref) return fallback;
  try {
    const u = new URL(ref);
    if (u.host !== req.get('host')) return fallback;
    return safePath(u.pathname + u.search) || fallback;
  } catch { return fallback; }
}

function dateBR(sqlDate, withTime = true) {
  if (!sqlDate) return '';
  const d = new Date(sqlDate.replace(' ', 'T') + 'Z');
  return d.toLocaleString('pt-BR', withTime
    ? { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }
    : { day: '2-digit', month: '2-digit', year: 'numeric' });
}

function timeBR(sqlDate) {
  if (!sqlDate) return '';
  const d = new Date(sqlDate.replace(' ', 'T') + 'Z');
  return d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
}

function initials(name) {
  return String(name || '?').split(/\s+/).filter(Boolean).slice(0, 2).map(w => w[0].toUpperCase()).join('');
}

const JOB_STATUS = {
  negociacao: { label: 'Em negociação', color: 'secondary', icon: 'bi-chat-dots' },
  aguardando_pagamento: { label: 'Aguardando pagamento', color: 'info', icon: 'bi-qr-code' },
  em_andamento: { label: 'Pago · em andamento', color: 'primary', icon: 'bi-hammer' },
  aguardando_confirmacao: { label: 'Aguardando confirmação do cliente', color: 'warning', icon: 'bi-hourglass-split' },
  concluido: { label: 'Concluído', color: 'success', icon: 'bi-check-circle' },
  cancelado: { label: 'Cancelado', color: 'danger', icon: 'bi-x-circle' },
};

const PAYMENT_STATUS = {
  aguardando_pagamento: { label: 'Aguardando pagamento', color: 'secondary', icon: 'bi-qr-code' },
  em_analise: { label: 'Comprovante em análise', color: 'warning', icon: 'bi-hourglass-split' },
  rejeitado: { label: 'Pagamento não confirmado', color: 'danger', icon: 'bi-x-circle' },
  retido: { label: 'Pago · retido na plataforma', color: 'primary', icon: 'bi-safe' },
  liberado: { label: 'Liberado · repasse em processamento', color: 'info', icon: 'bi-send' },
  repassado: { label: 'Repassado ao profissional', color: 'success', icon: 'bi-check-circle' },
  estornado: { label: 'Estornado ao cliente', color: 'dark', icon: 'bi-arrow-counterclockwise' },
  cancelado: { label: 'Cancelado', color: 'light', icon: 'bi-slash-circle' },
};

// Etapas que o profissional informa enquanto executa o serviço
const PROGRESS_STAGES = {
  agendado: { label: 'Serviço agendado', icon: 'bi-calendar-check' },
  a_caminho: { label: 'A caminho do local', icon: 'bi-truck' },
  em_execucao: { label: 'Em execução', icon: 'bi-hammer' },
  aguardando_material: { label: 'Aguardando material / retorno', icon: 'bi-pause-circle' },
};

const VERIFICATION = {
  nao_enviado: { label: 'Documentos não enviados', color: 'secondary' },
  em_analise: { label: 'Em análise', color: 'warning' },
  aprovado: { label: 'Verificado', color: 'success' },
  rejeitado: { label: 'Rejeitado', color: 'danger' },
};

// Filtra ids de categoria para apenas os existentes (evita violação de chave estrangeira → erro 500)
function validCategoryIds(raw) {
  const valid = new Set(all('SELECT id FROM categories').map(c => c.id));
  return [...new Set([].concat(raw || []).map(Number))].filter(id => valid.has(id));
}

function currentUser(id) {
  return id ? one('SELECT * FROM users WHERE id = ? AND deleted_at IS NULL', id) : null;
}

module.exports = {
  PUBLIC_DIR, PRIVATE_DIR,
  uploadPublicImage, uploadDocs, uploadChatMedia,
  requireAuth, requireRole, flash,
  onlyDigits, isValidCPF, maskCPF, pendingRequirements,
  FEE_PERCENT, platformFee, priceBreakdown, PAYMENT_STATUS, PROGRESS_STAGES,
  money, parseMoney, MAX_MONEY_CENTS, str, safePath, backUrl, validCategoryIds, dateBR, timeBR, initials, JOB_STATUS, VERIFICATION, currentUser,
};
