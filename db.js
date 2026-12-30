// Camada de dados — SQLite nativo do Node (node:sqlite, Node >= 22.13)
const path = require('path');
const fs = require('fs');
const { DatabaseSync } = require('node:sqlite');

// DATA_DIR permite trocar a pasta do banco (ex.: testes usam uma pasta temporária)
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

const db = new DatabaseSync(process.env.DB_FILE || path.join(DATA_DIR, 'trampuu.db'));
db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  role TEXT NOT NULL CHECK (role IN ('cliente','prestador','admin')),
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  phone TEXT,
  avatar TEXT,
  bio TEXT,
  years_experience INTEGER,
  -- endereço
  cep TEXT, street TEXT, number TEXT, complement TEXT,
  neighborhood TEXT, city TEXT, state TEXT,
  -- verificação de identidade
  cpf TEXT,
  doc_cpf TEXT, doc_antecedentes TEXT, doc_selfie TEXT,
  verification_status TEXT NOT NULL DEFAULT 'nao_enviado'
    CHECK (verification_status IN ('nao_enviado','em_analise','aprovado','rejeitado')),
  verification_note TEXT,
  verified_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS categories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  slug TEXT NOT NULL UNIQUE,
  icon TEXT NOT NULL DEFAULT 'bi-tools'
);

CREATE TABLE IF NOT EXISTS provider_categories (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  category_id INTEGER NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
  PRIMARY KEY (user_id, category_id)
);

CREATE TABLE IF NOT EXISTS provider_neighborhoods (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  neighborhood TEXT NOT NULL,
  PRIMARY KEY (user_id, neighborhood)
);

CREATE TABLE IF NOT EXISTS portfolio_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  provider_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  description TEXT,
  before_image TEXT,
  after_image TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Um "chamado" é a negociação/serviço entre um cliente e um prestador
CREATE TABLE IF NOT EXISTS jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  client_id INTEGER NOT NULL REFERENCES users(id),
  provider_id INTEGER NOT NULL REFERENCES users(id),
  category_id INTEGER REFERENCES categories(id),
  title TEXT NOT NULL,
  description TEXT,
  status TEXT NOT NULL DEFAULT 'negociacao'
    CHECK (status IN ('negociacao','aguardando_pagamento','em_andamento','aguardando_confirmacao','concluido','cancelado')),
  agreed_scope TEXT,
  agreed_price_cents INTEGER,
  address_shared INTEGER NOT NULL DEFAULT 0,
  completion_photo TEXT,
  completion_note TEXT,
  completion_requested_at TEXT,
  completed_at TEXT,
  progress_stage TEXT,
  progress_updated_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  sender_id INTEGER REFERENCES users(id),       -- NULL = mensagem do sistema
  type TEXT NOT NULL CHECK (type IN ('text','image','video','location','proposal','system')),
  body TEXT,
  file TEXT,
  meta TEXT,                                     -- JSON (proposta, localização...)
  read_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_messages_job ON messages(job_id, id);

CREATE TABLE IF NOT EXISTS reviews (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id INTEGER NOT NULL UNIQUE REFERENCES jobs(id),
  client_id INTEGER NOT NULL REFERENCES users(id),
  provider_id INTEGER NOT NULL REFERENCES users(id),
  rating INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 5),
  comment TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  job_id INTEGER REFERENCES jobs(id) ON DELETE CASCADE,
  message TEXT NOT NULL,
  link TEXT,
  read_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(user_id, read_at);
`);

// ---------- Migrações simples ----------
const userCols = db.prepare('PRAGMA table_info(users)').all().map(c => c.name);
if (!userCols.includes('deleted_at')) db.exec('ALTER TABLE users ADD COLUMN deleted_at TEXT');
if (!userCols.includes('password_changed_at')) db.exec('ALTER TABLE users ADD COLUMN password_changed_at INTEGER'); // epoch ms
// Chave PIX do profissional (para onde o valor do serviço é repassado)
if (!userCols.includes('pix_key_type')) db.exec('ALTER TABLE users ADD COLUMN pix_key_type TEXT');
if (!userCols.includes('pix_key')) db.exec('ALTER TABLE users ADD COLUMN pix_key TEXT');
if (!userCols.includes('pix_holder')) db.exec('ALTER TABLE users ADD COLUMN pix_holder TEXT');
if (!userCols.includes('pix_updated_at')) db.exec('ALTER TABLE users ADD COLUMN pix_updated_at TEXT');

// Bancos antigos: a restrição CHECK de jobs.status não conhece 'aguardando_pagamento' (SQLite não altera
// CHECK com ALTER TABLE): a tabela é recriada preservando os dados e os ids.
const jobsSql = db.prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'jobs'`).get().sql;
if (!jobsSql.includes('aguardando_pagamento')) {
  db.exec('PRAGMA foreign_keys = OFF');
  db.exec('BEGIN');
  try {
    db.exec(`CREATE TABLE jobs_new (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      client_id INTEGER NOT NULL REFERENCES users(id),
      provider_id INTEGER NOT NULL REFERENCES users(id),
      category_id INTEGER REFERENCES categories(id),
      title TEXT NOT NULL,
      description TEXT,
      status TEXT NOT NULL DEFAULT 'negociacao'
        CHECK (status IN ('negociacao','aguardando_pagamento','em_andamento','aguardando_confirmacao','concluido','cancelado')),
      agreed_scope TEXT,
      agreed_price_cents INTEGER,
      address_shared INTEGER NOT NULL DEFAULT 0,
      completion_photo TEXT,
      completion_note TEXT,
      completion_requested_at TEXT,
      completed_at TEXT,
      progress_stage TEXT,
      progress_updated_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`);
    const cols = ['id', 'client_id', 'provider_id', 'category_id', 'title', 'description', 'status', 'agreed_scope',
      'agreed_price_cents', 'address_shared', 'completion_photo', 'completion_note', 'completion_requested_at',
      'completed_at', 'created_at', 'updated_at'].join(', ');
    db.exec(`INSERT INTO jobs_new (${cols}) SELECT ${cols} FROM jobs`);
    db.exec('DROP TABLE jobs');
    db.exec('ALTER TABLE jobs_new RENAME TO jobs');
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  } finally {
    db.exec('PRAGMA foreign_keys = ON');
  }
}

db.exec('DROP TABLE IF EXISTS password_resets');

// Configurações gerais (chave PIX da plataforma...)
// A antiga tabela "payments" (taxa de inscrição) não é mais usada; em bancos antigos ela fica só como histórico.
db.exec(`
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT
);

-- Pagamento de um serviço (custódia): o cliente paga serviço + taxa da plataforma, o valor fica retido
-- e, após a aprovação do cliente, é repassado à chave PIX do profissional.
CREATE TABLE IF NOT EXISTS job_payments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id INTEGER NOT NULL UNIQUE REFERENCES jobs(id),       -- UNIQUE: um pagamento por chamado
  client_id INTEGER NOT NULL REFERENCES users(id),
  provider_id INTEGER NOT NULL REFERENCES users(id),
  service_cents INTEGER NOT NULL CHECK (service_cents > 0), -- valor do profissional
  fee_cents INTEGER NOT NULL CHECK (fee_cents >= 0),        -- taxa da plataforma
  total_cents INTEGER NOT NULL CHECK (total_cents = service_cents + fee_cents),
  txid TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'aguardando_pagamento'
    CHECK (status IN ('aguardando_pagamento','em_analise','rejeitado','retido','liberado','repassado','estornado','cancelado')),
  receipt_file TEXT,               -- comprovante do cliente
  payer_name TEXT,
  admin_note TEXT,
  payout_pix_type TEXT,            -- chave do profissional no momento da liberação
  payout_pix_key TEXT,
  payout_pix_holder TEXT,
  payout_receipt_file TEXT,        -- comprovante do repasse (admin)
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  submitted_at TEXT,
  confirmed_at TEXT,
  released_at TEXT,
  paid_out_at TEXT,
  reviewed_by INTEGER REFERENCES users(id)
);
CREATE INDEX IF NOT EXISTS idx_job_payments_status ON job_payments(status);
`); // recurso de recuperação por e-mail removido

// Categorias padrão (estrutura do sistema, criadas só se a tabela estiver vazia)
if (!db.prepare('SELECT COUNT(*) AS n FROM categories').get().n) {
  const ins = db.prepare('INSERT INTO categories (name, slug, icon) VALUES (?,?,?)');
  for (const c of [
    ['Pedreiro', 'pedreiro', 'bi-bricks'], ['Eletricista', 'eletricista', 'bi-lightning-charge'],
    ['Encanador', 'encanador', 'bi-droplet'], ['Pintor', 'pintor', 'bi-paint-bucket'],
    ['Diarista', 'diarista', 'bi-stars'], ['Jardineiro', 'jardineiro', 'bi-flower1'],
    ['Montador de móveis', 'montador-de-moveis', 'bi-box-seam'], ['Marido de aluguel', 'marido-de-aluguel', 'bi-tools'],
    ['Ar-condicionado', 'ar-condicionado', 'bi-snow'], ['Serralheiro', 'serralheiro', 'bi-gear'],
  ]) ins.run(...c);
}

// ---------- Helpers ----------
const one = (sql, ...p) => db.prepare(sql).get(...p);
const all = (sql, ...p) => db.prepare(sql).all(...p);
const run = (sql, ...p) => db.prepare(sql).run(...p);

function tx(fn) {
  db.exec('BEGIN');
  try { const r = fn(); db.exec('COMMIT'); return r; }
  catch (e) { db.exec('ROLLBACK'); throw e; }
}

function notify(userId, message, link, jobId = null) {
  run('INSERT INTO notifications (user_id, job_id, message, link) VALUES (?,?,?,?)', userId, jobId, message, link);
}

function providerStats(providerId) {
  return one(`SELECT COUNT(*) AS total, ROUND(COALESCE(AVG(rating),0),1) AS avg
              FROM reviews WHERE provider_id = ?`, providerId);
}

function providerCategories(providerId) {
  return all(`SELECT c.* FROM categories c JOIN provider_categories pc ON pc.category_id = c.id
              WHERE pc.user_id = ? ORDER BY c.name`, providerId);
}

function providerNeighborhoods(providerId) {
  return all('SELECT neighborhood FROM provider_neighborhoods WHERE user_id = ? ORDER BY neighborhood', providerId)
    .map(r => r.neighborhood);
}

db.exec(`
CREATE TABLE IF NOT EXISTS admin_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  admin_id INTEGER REFERENCES users(id),
  target_user_id INTEGER REFERENCES users(id),
  action TEXT NOT NULL,
  details TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_admin_audit_target ON admin_audit(target_user_id, id);
`);

function audit(adminId, targetUserId, action, details = null) {
  run('INSERT INTO admin_audit (admin_id, target_user_id, action, details) VALUES (?,?,?,?)',
    adminId, targetUserId, action, details == null ? null : (typeof details === 'string' ? details : JSON.stringify(details)));
}

function getSetting(key, fallback = null) {
  const r = one('SELECT value FROM settings WHERE key = ?', key);
  return r ? r.value : fallback;
}
function setSetting(key, value) {
  run('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, value);
}

// ---------- Sessões persistentes (sobrevivem a deploys/reinícios) ----------
db.exec(`
CREATE TABLE IF NOT EXISTS sessions (
  sid TEXT PRIMARY KEY,
  sess TEXT NOT NULL,
  expires INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires);
`);

// ---------- Integridade ----------
// CPF único entre contas ativas (a checagem na aplicação sozinha não impede corridas entre requisições)
try {
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_cpf ON users(cpf) WHERE cpf IS NOT NULL');
} catch (e) {
  console.warn('[aviso] Não foi possível criar o índice único de CPF (há CPFs duplicados no banco):', e.message);
}
// Uma avaliação por chamado já é garantida por UNIQUE(job_id); índices para consultas frequentes:
db.exec(`
CREATE INDEX IF NOT EXISTS idx_jobs_client ON jobs(client_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_jobs_provider ON jobs(provider_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_reviews_provider ON reviews(provider_id);
`);

module.exports = { DATA_DIR, audit, getSetting, setSetting, db, one, all, run, tx, notify, providerStats, providerCategories, providerNeighborhoods };
