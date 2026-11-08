// Cria (ou redefine a senha de) um usuário administrador com senha forte gerada aleatoriamente.
// Uso: node scripts/create-admin.js <email> ["Nome"] [--reset]
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { one, run } = require('../db');

const args = process.argv.slice(2);
const reset = args.includes('--reset');
const [email, name = 'Administrador'] = args.filter(a => a !== '--reset');

if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
  console.error('Uso: node scripts/create-admin.js <email> ["Nome"] [--reset]');
  process.exit(1);
}

// 24 caracteres de um alfabeto sem ambiguidades (~140 bits de entropia)
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%&*-_+=';
const password = Array.from(crypto.randomBytes(24), b => ALPHABET[b % ALPHABET.length]).join('');
const hash = bcrypt.hashSync(password, 12);
const normalized = email.trim().toLowerCase();
const existing = one('SELECT id, role FROM users WHERE email = ?', normalized);

if (existing && !reset) {
  console.error(`Já existe um usuário com o e-mail ${normalized}. Use --reset para gerar uma nova senha.`);
  process.exit(1);
}
if (existing) {
  // password_changed_at encerra as sessões abertas com a senha antiga
  run(`UPDATE users SET password_hash = ?, password_changed_at = ?, role = 'admin' WHERE id = ? AND deleted_at IS NULL`, hash, Date.now(), existing.id);
} else {
  run(`INSERT INTO users (role, name, email, password_hash, verification_status, verified_at)
       VALUES ('admin', ?, ?, ?, 'aprovado', datetime('now'))`, name, normalized, hash);
}

console.log(`\nAdministrador ${existing ? 'atualizado' : 'criado'}:
  E-mail: ${normalized}
  Senha:  ${password}

Guarde esta senha em um gerenciador de senhas — ela não é armazenada em texto e não será exibida novamente.\n`);
