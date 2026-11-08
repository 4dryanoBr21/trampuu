const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const multer = require('multer');
const { one, providerCategories, providerNeighborhoods, hasPaidFee } = require('../db');

// ---------- Uploads ----------
// UPLOADS_DIR permite apontar para um disco persistente (ex.: /var/data/uploads no Render)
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

function makeUpload(dir, allowed, maxMb = 25) {
  return multer({
    storage: multer.diskStorage({
      destination: dir,
      filename: (req, file, cb) => cb(null, crypto.randomBytes(16).toString('hex') + EXT[file.mimetype]),
    }),
    limits: { fileSize: maxMb * 1024 * 1024, files: 10 },
    fileFilter: (req, file, cb) => {
      if (allowed.includes(file.mimetype)) return cb(null, true);
      const err = new Error('Tipo de arquivo não permitido: ' + file.originalname);
      err.status = 400;
      cb(err);
    },
  });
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
function pendingRequirements(user) {
  const p = [];
  if (!user) return ['login'];
  if (user.role === 'admin') return p;
  if (!hasPaidFee(user.id)) p.push({ key: 'fee', label: 'Pagar a taxa de inscrição (PIX)', link: '/conta/pagamento' });
  if (!user.phone) p.push({ key: 'phone', label: 'Informar telefone', link: '/conta/perfil' });
  if (user.role === 'cliente') {
    const addrOk = ['cep', 'street', 'number', 'neighborhood', 'city', 'state'].every(f => user[f]);
    if (!addrOk) p.push({ key: 'address', label: 'Preencher endereço completo', link: '/conta/perfil' });
  }
  if (user.role === 'prestador') {
    if (!user.avatar) p.push({ key: 'avatar', label: 'Adicionar foto de perfil', link: '/conta/perfil' });
    if (!providerCategories(user.id).length) p.push({ key: 'cats', label: 'Escolher áreas de atuação', link: '/conta/perfil' });
    if (!providerNeighborhoods(user.id).length) p.push({ key: 'hoods', label: 'Informar bairros atendidos', link: '/conta/perfil' });
  }
  if (user.verification_status === 'nao_enviado' || user.verification_status === 'rejeitado')
    p.push({ key: 'docs', label: 'Enviar documentos para verificação', link: '/conta/verificacao' });
  else if (user.verification_status === 'em_analise')
    p.push({ key: 'docs_wait', label: 'Aguardar aprovação dos documentos', link: '/conta/verificacao' });
  return p;
}

// ---------- Formatação ----------
function money(cents) {
  if (cents == null) return '—';
  return (cents / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
}

function parseMoney(str) {
  // aceita "1.234,56", "1234.56", "350"
  let s = String(str || '').trim().replace(/[^\d,.-]/g, '');
  if (s.includes(',')) s = s.replace(/\./g, '').replace(',', '.');
  const n = Number(s);
  return Number.isFinite(n) && n > 0 ? Math.round(n * 100) : null;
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
  em_andamento: { label: 'Acordado · em andamento', color: 'primary', icon: 'bi-hammer' },
  aguardando_confirmacao: { label: 'Aguardando confirmação do cliente', color: 'warning', icon: 'bi-hourglass-split' },
  concluido: { label: 'Concluído', color: 'success', icon: 'bi-check-circle' },
  cancelado: { label: 'Cancelado', color: 'danger', icon: 'bi-x-circle' },
};

const VERIFICATION = {
  nao_enviado: { label: 'Documentos não enviados', color: 'secondary' },
  em_analise: { label: 'Em análise', color: 'warning' },
  aprovado: { label: 'Verificado', color: 'success' },
  rejeitado: { label: 'Rejeitado', color: 'danger' },
};

function currentUser(id) {
  return id ? one('SELECT * FROM users WHERE id = ? AND deleted_at IS NULL', id) : null;
}

module.exports = {
  PUBLIC_DIR, PRIVATE_DIR,
  uploadPublicImage, uploadDocs, uploadChatMedia,
  requireAuth, requireRole, flash,
  onlyDigits, isValidCPF, maskCPF, pendingRequirements,
  money, parseMoney, dateBR, timeBR, initials, JOB_STATUS, VERIFICATION, currentUser,
};
