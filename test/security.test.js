// Testes de segurança e integridade de ponta a ponta.
// Sobe o servidor real com banco e uploads em pasta temporária e exercita os fluxos via HTTP.
// Uso: npm test
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const ROOT = path.join(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'trampuu-test-'));
const ENV = {
  ...process.env,
  DATA_DIR: path.join(TMP, 'data'),
  UPLOADS_DIR: path.join(TMP, 'uploads'),
  SESSION_SECRET: 'segredo-de-teste',
  HOST: '127.0.0.1',
  PORT: String(20000 + Math.floor(Math.random() * 20000)),
  NODE_ENV: 'test',
  NGROK: '',
  REGISTER_LIMIT: '15',
};
// os testes de unidade carregam lib/helpers (que abre o banco): nunca usar o banco real
process.env.DATA_DIR = ENV.DATA_DIR;
process.env.UPLOADS_DIR = ENV.UPLOADS_DIR;
const BASE = `http://127.0.0.1:${ENV.PORT}`;
let server, stderr = '', db;
const serverErrors = []; // respostas 5xx observadas

// ---------- utilidades ----------
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, 1)]);
const PDF = Buffer.from('%PDF-1.4\n%fake\n');
const png = (name = 'a.png') => new File([PNG], name, { type: 'image/png' });
const pdf = (name = 'a.pdf') => new File([PDF], name, { type: 'application/pdf' });

function cpf(seed) {
  const d = String(100000000 + seed * 7919).slice(-9).split('').map(Number);
  for (const len of [9, 10]) {
    const sum = d.slice(0, len).reduce((acc, n, i) => acc + n * (len + 1 - i), 0);
    d.push(((sum * 10) % 11) % 10);
  }
  return d.join('');
}

class Client {
  constructor() { this.cookie = null; }
  async req(method, url, { form, multipart, headers = {}, origin = BASE } = {}) {
    const h = { ...headers };
    if (this.cookie) h.cookie = this.cookie;
    if (method !== 'GET' && origin) h.origin = origin;
    let body;
    if (form) body = new URLSearchParams(form);
    if (multipart) {
      body = new FormData();
      for (const [k, v] of Array.isArray(multipart) ? multipart : Object.entries(multipart)) {
        for (const item of [].concat(v)) body.append(k, item);
      }
    }
    const res = await fetch(BASE + url, { method, headers: h, body, redirect: 'manual' });
    for (const c of res.headers.getSetCookie()) {
      const m = c.match(/^sid=([^;]*)/);
      if (m) this.cookie = `sid=${m[1]}`;
    }
    const text = await res.text();
    if (res.status >= 500) serverErrors.push(`${method} ${url} -> ${res.status}`);
    return { status: res.status, location: res.headers.get('location'), headers: res.headers, text };
  }
  get(url, o) { return this.req('GET', url, o); }
  post(url, form = {}, o = {}) { return this.req('POST', url, { ...o, form }); }
  upload(url, multipart, o = {}) { return this.req('POST', url, { ...o, multipart }); }
}

const q = (sql, ...p) => db.prepare(sql).get(...p);
const qa = (sql, ...p) => db.prepare(sql).all(...p);

async function waitForServer() {
  for (let i = 0; i < 100; i++) {
    try { await fetch(BASE + '/como-funciona'); return; } catch { await new Promise(r => setTimeout(r, 100)); }
  }
  throw new Error('servidor não subiu:\n' + stderr);
}

// ---------- estado compartilhado ----------
const admin = new Client();
const users = {}; // nome -> { client, id, email, password }
let adminPassword;

async function register(name, role, email, password = 'senha-forte-123') {
  const c = new Client();
  const r = await c.post('/cadastro', { name, email, password, password2: password, terms: 'on', role });
  assert.equal(r.status, 302, `cadastro de ${email}: ${r.status}`);
  const id = q('SELECT id FROM users WHERE email = ?', email).id;
  users[email] = { client: c, id, email, password };
  return users[email];
}

async function pay(u) {
  const r = await u.client.upload('/conta/pagamento', { payer_name: 'Pagador Teste', receipt: png() });
  assert.equal(r.status, 302);
  const p = q('SELECT id FROM payments WHERE user_id = ?', u.id);
  assert.equal((await admin.post(`/admin/pagamentos/${p.id}`, { decision: 'aprovar' })).status, 302);
}

async function onboard(name, role, email, seed) {
  const u = await register(name, role, email);
  await pay(u);
  const profile = role === 'prestador'
    ? { name, phone: '11912345678', categories: '1', neighborhoods: 'Centro, Vila Nova', avatar: png() }
    : { name, phone: '11912345678', cep: '01001000', street: 'Rua A', number: '10', neighborhood: 'Centro', city: 'São Paulo', state: 'SP' };
  assert.equal((await u.client.upload('/conta/perfil', profile)).status, 302);
  const docs = { cpf: cpf(seed), doc_cpf: png(), doc_antecedentes: pdf(), doc_selfie: png() };
  assert.equal((await u.client.upload('/conta/verificacao', docs)).status, 302);
  assert.equal((await admin.post(`/admin/verificacao/${u.id}`, { decision: 'aprovar' })).status, 302);
  return u;
}

before(async () => {
  const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'scripts/create-admin.js', 'admin@teste.com', 'Admin Teste'], { cwd: ROOT, env: ENV, encoding: 'utf8' });
  adminPassword = r.stdout.match(/Senha:\s+(\S+)/)[1];
  server = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server.js'], { cwd: ROOT, env: ENV });
  server.stderr.on('data', d => { stderr += d; });
  await waitForServer();
  db = new DatabaseSync(path.join(ENV.DATA_DIR, 'trampuu.db'));
  assert.equal((await admin.post('/entrar', { email: 'admin@teste.com', password: adminPassword })).status, 302);
  assert.equal((await admin.post('/admin/pix', { key_type: 'cpf', key: '529.982.247-25', name: 'Recebedor', city: 'Sao Paulo', fee: '25,00' })).status, 302);
});

after(() => {
  server?.kill('SIGTERM');
  try { db?.close(); } catch { /* ok */ }
  fs.rmSync(TMP, { recursive: true, force: true });
});

// =====================================================================
test('cabeçalhos de segurança em páginas e arquivos estáticos', async () => {
  for (const url of ['/', '/static/js/app.js', '/vendor/bootstrap/css/bootstrap.min.css']) {
    const r = await new Client().get(url);
    assert.equal(r.status, 200, url);
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff', url);
    assert.match(r.headers.get('content-security-policy') || '', /script-src 'self'/, url);
    assert.equal(r.headers.get('x-frame-options'), 'DENY', url);
  }
  assert.equal((await new Client().get('/')).headers.get('x-powered-by'), null);
});

test('nenhuma view usa handlers inline (on*) nem scripts inline — exigido pela CSP', () => {
  const walk = d => fs.readdirSync(d, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]);
  for (const f of walk(path.join(ROOT, 'views'))) {
    const src = fs.readFileSync(f, 'utf8');
    assert.doesNotMatch(src, /\son[a-z]+\s*=/i, `handler inline em ${f}`);
    assert.doesNotMatch(src, /<script(?![^>]*\bsrc=)[^>]*>/i, `script inline em ${f}`);
  }
});

test('percurso de diretório não expõe banco nem arquivos privados', async () => {
  const c = new Client();
  for (const url of ['/uploads/../data/trampuu.db', '/uploads/..%2f..%2fdata%2ftrampuu.db', '/uploads/%2e%2e/private/x',
    '/static/../server.js', '/static/..%2fserver.js', '/vendor/bootstrap/..%2f..%2f..%2f.env']) {
    const r = await c.get(url);
    assert.notEqual(r.status, 200, url);
    assert.doesNotMatch(r.text, /SQLite format|SESSION_SECRET|require\(/, url);
  }
});

// =====================================================================
test('autenticação: sessão nova no login, mensagem genérica e logout', async () => {
  const u = await register('Cliente Sessao', 'cliente', 'sessao@teste.com');
  const c = new Client();
  await c.get('/entrar');
  const wrongPass = await c.post('/entrar', { email: u.email, password: 'errada-123' });
  const noUser = await c.post('/entrar', { email: 'nao-existe@teste.com', password: 'errada-123' });
  assert.equal(wrongPass.status, 401);
  assert.equal(noUser.status, 401);
  assert.ok(wrongPass.text.includes('E-mail ou senha incorretos') && noUser.text.includes('E-mail ou senha incorretos'));
  c.cookie = 'sid=s%3Afixado.invalido';
  const ok = await c.post('/entrar', { email: u.email, password: u.password });
  assert.equal(ok.status, 302);
  assert.notEqual(c.cookie, 'sid=s%3Afixado.invalido', 'sessão deve ser regenerada (anti session fixation)');
  assert.equal((await c.get('/conta/pagamento')).status, 200);
  await c.post('/sair');
  assert.equal((await c.get('/conta/pagamento')).status, 302, 'após sair, sessão não vale mais');
});

test('força bruta: login bloqueado após tentativas seguidas', async () => {
  await register('Alvo Forca Bruta', 'cliente', 'alvo@teste.com');
  const c = new Client();
  const codes = [];
  for (let i = 0; i < 9; i++) codes.push((await c.post('/entrar', { email: 'alvo@teste.com', password: 'chute-' + i })).status);
  assert.equal(codes.at(-1), 429, codes.join(','));
  // nem a senha correta passa durante o bloqueio
  assert.equal((await c.post('/entrar', { email: 'alvo@teste.com', password: users['alvo@teste.com'].password })).status, 429);
});

test('cadastro: validações, papel admin não pode ser escolhido e campos repetidos não quebram', async () => {
  const c = new Client();
  assert.equal((await c.post('/cadastro', { name: 'Hacker', email: 'h@teste.com', password: '12345678', password2: '12345678', terms: 'on', role: 'admin' })).status, 302);
  assert.equal(q('SELECT role FROM users WHERE email = ?', 'h@teste.com').role, 'cliente');
  const dup = await new Client().post('/cadastro', { name: 'Outro', email: 'H@TESTE.COM ', password: '12345678', password2: '12345678', terms: 'on' });
  assert.equal(dup.status, 422, 'e-mail duplicado (maiúsculas/espaços) deve ser recusado');
  const arr = await new Client().req('POST', '/cadastro', { form: [['name', 'aa'], ['name', 'bb'], ['email', 'x@y.co'], ['email', 'z@y.co']] });
  assert.equal(arr.status, 422);
  const long = await new Client().post('/cadastro', { name: 'Senha Longa', email: 'longa@teste.com', password: 'a'.repeat(80), password2: 'a'.repeat(80), terms: 'on' });
  assert.equal(long.status, 422, 'senha acima de 72 bytes (limite do bcrypt) deve ser recusada');
});

// =====================================================================
test('CSRF: POST de outra origem é bloqueado', async () => {
  const u = users['sessao@teste.com'];
  await u.client.post('/entrar', { email: u.email, password: u.password });
  const r = await u.client.post('/conta/excluir', { password: u.password, confirm: 'EXCLUIR' }, { origin: 'https://atacante.example' });
  assert.equal(r.status, 403);
  assert.ok(q('SELECT 1 FROM users WHERE id = ? AND deleted_at IS NULL', u.id), 'conta não pode ter sido excluída');
  const r2 = await u.client.post('/conta/senha', { current: u.password, password: 'nova-senha-123', password2: 'nova-senha-123' }, { origin: 'null' });
  assert.equal(r2.status, 403, 'Origin "null" (iframe sandbox/data:) também é bloqueado');
});

// =====================================================================
test('taxa de inscrição: usuário sem pagamento não acessa áreas internas por nenhuma variação de URL', async () => {
  const u = await register('Sem Pagamento', 'cliente', 'naopagou@teste.com');
  const c = u.client;
  for (const url of ['/conta/painel', '/CONTA/painel', '/Conta/Perfil', '/conta//painel', '/chamados/novo?prestador=1', '/CHAMADOS/1', '/conta/painel/', '/conta/verificacao']) {
    const r = await c.get(url);
    assert.equal(r.status, 302, url);
    assert.equal(r.location, '/conta/pagamento', url);
  }
  for (const url of ['/conta/perfil', '/CONTA/PERFIL', '/chamados/1/mensagens', '/conta/verificacao']) {
    const r = await c.post(url, { name: 'x' });
    assert.equal(r.status, 402, 'POST ' + url);
  }
  assert.equal((await c.get('/conta/pagamento')).status, 200);
  assert.equal((await c.get('/conta/senha')).status, 200);
  assert.equal((await c.get('/conta/pagamentoXYZ')).status, 302, 'prefixo parecido não libera');
});

test('pagamento: comprovante falso é recusado, reenvio só após recusa e valor vem do servidor', async () => {
  const u = users['naopagou@teste.com'];
  const fake = new File([Buffer.from('<html><script>alert(1)</script>')], 'comp.png', { type: 'image/png' });
  const r = await u.client.upload('/conta/pagamento', { payer_name: 'Fulano', receipt: fake });
  assert.equal(r.status, 400, 'arquivo que não é imagem/PDF de verdade');
  assert.equal(q('SELECT COUNT(*) AS n FROM payments WHERE user_id = ?', u.id).n, 0);
  assert.equal((await u.client.upload('/conta/pagamento', { payer_name: 'Fulano', receipt: pdf(), amount_cents: '1' })).status, 302);
  const p = q('SELECT * FROM payments WHERE user_id = ?', u.id);
  assert.equal(p.amount_cents, 2500, 'valor da taxa não pode vir do formulário');
  assert.equal(p.status, 'em_analise');
  assert.equal((await u.client.upload('/conta/pagamento', { payer_name: 'Fulano', receipt: png() })).status, 302);
  assert.equal(q('SELECT receipt_file FROM payments WHERE id = ?', p.id).receipt_file, p.receipt_file, 'reenvio em análise não troca o comprovante');
  assert.equal((await u.client.post(`/admin/pagamentos/${p.id}`, { decision: 'aprovar' })).status, 403, 'usuário não aprova o próprio pagamento');
  assert.equal(q('SELECT status FROM payments WHERE id = ?', p.id).status, 'em_analise');
});

// =====================================================================
test('fluxo completo e onboarding de cliente e prestadores', async () => {
  await onboard('Cliente Um', 'cliente', 'cliente1@teste.com', 1);
  await onboard('Prestador Um', 'prestador', 'prestador1@teste.com', 2);
  await onboard('Prestador Dois', 'prestador', 'prestador2@teste.com', 3);
  await onboard('Intruso Cliente', 'cliente', 'intruso@teste.com', 4);
  const s = await new Client().get('/buscar?categoria=pedreiro');
  assert.ok(s.text.includes('Prestador Um'));
});

test('perfil: categorias inexistentes e campos repetidos não causam erro 500; nome travado após verificação', async () => {
  const p = users['prestador1@teste.com'];
  const r = await p.client.upload('/conta/perfil', [['name', 'Nome Trocado'], ['phone', '11912345678'], ['categories', '99999'], ['categories', '1'], ['categories', 'abc'], ['neighborhoods', 'Centro'], ['years_experience', '-5']]);
  assert.equal(r.status, 422, 'anos de experiência negativo');
  const r2 = await p.client.upload('/conta/perfil', [['name', 'Nome Trocado'], ['phone', '11912345678'], ['categories', '99999'], ['categories', '1'], ['neighborhoods', 'Centro']]);
  assert.equal(r2.status, 302);
  assert.equal(q('SELECT name FROM users WHERE id = ?', p.id).name, 'Prestador Um', 'nome não muda após verificação');
  assert.deepEqual(qa('SELECT category_id FROM provider_categories WHERE user_id = ?', p.id).map(x => x.category_id), [1]);
});

test('verificação: CPF já usado por outra conta é recusado e documentos aprovados não são reenviados', async () => {
  const u = await register('Clone de CPF', 'cliente', 'clone@teste.com');
  await pay(u);
  const r = await u.client.upload('/conta/verificacao', { cpf: cpf(1), doc_cpf: png(), doc_antecedentes: pdf(), doc_selfie: png() });
  assert.equal(r.status, 422);
  const selfiePdf = await u.client.upload('/conta/verificacao', { cpf: cpf(50), doc_cpf: png(), doc_antecedentes: pdf(), doc_selfie: pdf() });
  assert.equal(selfiePdf.status, 422, 'selfie precisa ser imagem');
  const v = users['cliente1@teste.com'];
  const before = q('SELECT doc_cpf FROM users WHERE id = ?', v.id).doc_cpf;
  await v.client.upload('/conta/verificacao', { cpf: cpf(51), doc_cpf: png(), doc_antecedentes: pdf(), doc_selfie: png() });
  assert.equal(q('SELECT doc_cpf FROM users WHERE id = ?', v.id).doc_cpf, before);
  assert.throws(() => {
    const w = new DatabaseSync(path.join(ENV.DATA_DIR, 'trampuu.db'));
    try { w.prepare('UPDATE users SET cpf = ? WHERE id = ?').run(cpf(1), u.id); } finally { w.close(); }
  }, /UNIQUE/, 'o banco também garante CPF único');
});

// =====================================================================
test('uploads: conteúdo falso, tipo proibido e campo inesperado são recusados sem sobrar arquivo', async () => {
  const p = users['prestador1@teste.com'];
  const countFiles = () => fs.readdirSync(path.join(ENV.UPLOADS_DIR, 'public')).length + fs.readdirSync(path.join(ENV.UPLOADS_DIR, 'private')).length;
  const n0 = countFiles();
  const html = new File([Buffer.from('<html><script>alert(document.cookie)</script></html>')], 'x.png', { type: 'image/png' });
  const svg = new File([Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>')], 'x.svg', { type: 'image/svg+xml' });
  const exe = new File([Buffer.from('MZ\x90\x00')], 'x.jpg', { type: 'image/jpeg' });
  assert.equal((await p.client.upload('/conta/portfolio', { title: 'Teste', after_image: html })).status, 400);
  assert.equal((await p.client.upload('/conta/portfolio', { title: 'Teste', after_image: svg })).status, 400);
  assert.equal((await p.client.upload('/conta/portfolio', { title: 'Teste', after_image: exe })).status, 400);
  assert.equal((await p.client.upload('/conta/portfolio', { title: 'Teste', before_image: png(), after_image: html })).status, 400, 'um arquivo ruim descarta todos');
  assert.equal((await p.client.upload('/conta/portfolio', { title: 'Teste', campo_estranho: png() })).status, 400, 'campo de arquivo inesperado: 400, não 500');
  await new Promise(r => setTimeout(r, 200));
  assert.equal(countFiles(), n0, 'nenhum arquivo órfão no disco');
  const big = new File([Buffer.concat([PNG, Buffer.alloc(9 * 1024 * 1024)])], 'big.png', { type: 'image/png' });
  assert.equal((await p.client.upload('/conta/portfolio', { title: 'Grande', after_image: big })).status, 413);
});

test('uploads públicos são servidos com sandbox e só o dono remove item do portfólio', async () => {
  const p = users['prestador1@teste.com'];
  const p2 = users['prestador2@teste.com'];
  assert.equal((await p.client.upload('/conta/portfolio', { title: 'Banheiro', after_image: png() })).status, 302);
  const item = q('SELECT * FROM portfolio_items WHERE provider_id = ?', p.id);
  const r = await new Client().get('/uploads/' + item.after_image);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('content-type'), 'image/png');
  assert.match(r.headers.get('content-security-policy'), /sandbox/);
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  await p2.client.post(`/conta/portfolio/${item.id}/excluir`);
  assert.ok(q('SELECT 1 FROM portfolio_items WHERE id = ?', item.id), 'outro prestador não remove o item');
  assert.equal((await users['cliente1@teste.com'].client.post(`/conta/portfolio/${item.id}/excluir`)).status, 403, 'cliente não acessa portfólio');
});

// =====================================================================
let jobId;
test('chamado: duplicado é bloqueado e só cliente verificado contata prestador verificado', async () => {
  const c = users['cliente1@teste.com'];
  const p = users['prestador1@teste.com'];
  const form = { provider_id: String(p.id), category_id: '1', title: 'Vazamento na pia', description: 'Vazamento embaixo da pia da cozinha há 2 dias' };
  const r = await c.client.upload('/chamados/novo', { ...form, media: png() });
  assert.equal(r.status, 302);
  jobId = Number(r.location.split('/').pop());
  const r2 = await c.client.upload('/chamados/novo', form);
  assert.equal(r2.location, `/chamados/${jobId}`, 'segundo envio reaproveita o chamado aberto');
  assert.equal(q('SELECT COUNT(*) AS n FROM jobs WHERE client_id = ?', c.id).n, 1);
  const bad = await c.client.upload('/chamados/novo', { ...form, category_id: '5' });
  assert.equal(bad.location, `/chamados/${jobId}`);
  const asProvider = await p.client.upload('/chamados/novo', { ...form, provider_id: String(users['prestador2@teste.com'].id) });
  assert.equal(asProvider.status, 302);
  assert.equal(q('SELECT COUNT(*) AS n FROM jobs').n, 1, 'prestador não abre chamado');
  const unverified = await register('Prestador Pendente', 'prestador', 'pendente@teste.com');
  await pay(unverified);
  const r3 = await users['intruso@teste.com'].client.upload('/chamados/novo', { ...form, provider_id: String(unverified.id) });
  assert.equal(r3.location, '/buscar', 'prestador não verificado não recebe chamados');
  assert.equal((await new Client().get(`/prestador/${unverified.id}`)).status, 404, 'perfil não verificado não é público');
});

test('chamado: terceiros não leem chat, mensagens nem arquivos (IDOR)', async () => {
  const intruso = users['intruso@teste.com'];
  const p2 = users['prestador2@teste.com'];
  const msgFile = q('SELECT id FROM messages WHERE job_id = ? AND file IS NOT NULL', jobId);
  for (const who of [intruso, p2]) {
    assert.equal((await who.client.get(`/chamados/${jobId}`)).status, 404);
    assert.equal((await who.client.get(`/chamados/${jobId}/mensagens?after=0`)).status, 404);
    assert.equal((await who.client.get(`/arquivos/mensagem/${msgFile.id}`)).status, 404);
    assert.equal((await who.client.get(`/arquivos/conclusao/${jobId}`)).status, 404);
    for (const action of ['mensagens', 'localizacao', 'proposta', 'confirmar', 'cancelar', 'avaliar', 'ajustes']) {
      assert.equal((await who.client.post(`/chamados/${jobId}/${action}`, { body: 'oi', scope: 'escopo grande o bastante', price: '100' })).status, 404, action);
    }
  }
  assert.equal(q('SELECT COUNT(*) AS n FROM messages WHERE job_id = ? AND sender_id IN (?, ?)', jobId, intruso.id, p2.id).n, 0);
  assert.equal((await new Client().get(`/arquivos/mensagem/${msgFile.id}`)).status, 302, 'anônimo vai para o login');
  const c = users['cliente1@teste.com'];
  const f = await c.client.get(`/arquivos/mensagem/${msgFile.id}`);
  assert.equal(f.status, 200);
  assert.match(f.headers.get('content-security-policy'), /sandbox/);
  assert.equal((await admin.get(`/arquivos/mensagem/${msgFile.id}`)).status, 200);
});

test('documentos e comprovantes: só o dono e o admin', async () => {
  const c = users['cliente1@teste.com'];
  const intruso = users['intruso@teste.com'];
  for (const f of ['doc_cpf', 'doc_antecedentes', 'doc_selfie']) {
    assert.equal((await intruso.client.get(`/arquivos/documento/${c.id}/${f}`)).status, 404);
    assert.equal((await c.client.get(`/arquivos/documento/${c.id}/${f}`)).status, 200);
    assert.equal((await admin.get(`/arquivos/documento/${c.id}/${f}`)).status, 200);
  }
  assert.equal((await c.client.get(`/arquivos/documento/${c.id}/password_hash`)).status, 404, 'campo fora da lista');
  const pay = q('SELECT id FROM payments WHERE user_id = ?', c.id);
  assert.equal((await intruso.client.get(`/arquivos/pagamento/${pay.id}`)).status, 404);
  assert.equal((await c.client.get(`/arquivos/pagamento/${pay.id}`)).status, 200);
});

test('chamado: máquina de estados respeita quem pode fazer o quê', async () => {
  const c = users['cliente1@teste.com'];
  const p = users['prestador1@teste.com'];
  const status = () => q('SELECT status FROM jobs WHERE id = ?', jobId).status;
  // cliente não envia proposta; prestador não compartilha localização
  await c.client.post(`/chamados/${jobId}/proposta`, { scope: 'Trocar sifão e vedação completa', price: '100' });
  assert.equal(q(`SELECT COUNT(*) AS n FROM messages WHERE job_id = ? AND type = 'proposal'`, jobId).n, 0);
  await p.client.post(`/chamados/${jobId}/localizacao`, {});
  assert.equal(q(`SELECT COUNT(*) AS n FROM messages WHERE job_id = ? AND type = 'location'`, jobId).n, 0);
  // valores inválidos
  for (const price of ['0', '-10', 'abc', '99999999999', '1e5']) {
    await p.client.post(`/chamados/${jobId}/proposta`, { scope: 'Trocar sifão e vedação completa', price });
  }
  assert.equal(q(`SELECT COUNT(*) AS n FROM messages WHERE job_id = ? AND type = 'proposal'`, jobId).n, 0, 'nenhum valor inválido gerou proposta');
  // proposta "1.500" = R$ 1.500,00
  await p.client.post(`/chamados/${jobId}/proposta`, { scope: 'Trocar sifão e vedação completa', price: '1.500' });
  await p.client.post(`/chamados/${jobId}/proposta`, { scope: 'Trocar sifão, vedação e torneira', price: '1.800,50' });
  const props = qa(`SELECT id, meta FROM messages WHERE job_id = ? AND type = 'proposal' ORDER BY id`, jobId).map(m => ({ id: m.id, ...JSON.parse(m.meta) }));
  assert.deepEqual(props.map(m => [m.price_cents, m.status]), [[150000, 'substituida'], [180050, 'pendente']]);
  // prestador não aceita a própria proposta; proposta substituída não pode ser aceita
  await p.client.post(`/chamados/${jobId}/proposta/${props[1].id}/aceitar`);
  await c.client.post(`/chamados/${jobId}/proposta/${props[0].id}/aceitar`);
  assert.equal(status(), 'negociacao');
  // não dá para concluir/confirmar/avaliar antes da hora
  await p.client.upload(`/chamados/${jobId}/concluir`, { photo: png() });
  await c.client.post(`/chamados/${jobId}/confirmar`);
  await c.client.post(`/chamados/${jobId}/avaliar`, { rating: '5' });
  assert.equal(status(), 'negociacao');
  assert.equal(q('SELECT COUNT(*) AS n FROM reviews').n, 0);
  // aceite
  await c.client.post(`/chamados/${jobId}/proposta/${props[1].id}/aceitar`);
  assert.equal(status(), 'em_andamento');
  assert.equal(q('SELECT agreed_price_cents FROM jobs WHERE id = ?', jobId).agreed_price_cents, 180050);
  await c.client.post(`/chamados/${jobId}/proposta/${props[1].id}/aceitar`);
  assert.equal(q(`SELECT COUNT(*) AS n FROM messages WHERE job_id = ? AND type = 'system' AND body LIKE '%aceitou%'`, jobId).n, 1, 'aceite repetido não duplica');
  assert.equal((await c.client.post(`/chamados/${jobId}/cancelar`)).status, 302);
  assert.equal(status(), 'em_andamento', 'serviço acordado não pode ser cancelado unilateralmente');
  // conclusão exige imagem real
  await p.client.upload(`/chamados/${jobId}/concluir`, { note: 'ok' });
  assert.equal(status(), 'em_andamento');
  await c.client.upload(`/chamados/${jobId}/concluir`, { photo: png() });
  assert.equal(status(), 'em_andamento', 'cliente não marca como concluído');
  await p.client.upload(`/chamados/${jobId}/concluir`, { photo: png(), note: 'Pronto' });
  assert.equal(status(), 'aguardando_confirmacao');
  await p.client.post(`/chamados/${jobId}/confirmar`);
  assert.equal(status(), 'aguardando_confirmacao', 'prestador não confirma pelo cliente');
  await c.client.post(`/chamados/${jobId}/ajustes`, { reason: 'Ainda pinga' });
  assert.equal(status(), 'em_andamento');
  await p.client.upload(`/chamados/${jobId}/concluir`, { photo: png() });
  await c.client.post(`/chamados/${jobId}/confirmar`);
  assert.equal(status(), 'concluido');
  // avaliação: nota válida, uma vez só, só o cliente
  for (const rating of ['0', '6', '4.5', 'abc']) await c.client.post(`/chamados/${jobId}/avaliar`, { rating });
  await p.client.post(`/chamados/${jobId}/avaliar`, { rating: '5' });
  assert.equal(q('SELECT COUNT(*) AS n FROM reviews').n, 0);
  await c.client.post(`/chamados/${jobId}/avaliar`, { rating: '4', comment: 'Bom' });
  await c.client.post(`/chamados/${jobId}/avaliar`, { rating: '1', comment: 'Mudei de ideia' });
  assert.deepEqual({ ...q('SELECT rating, comment FROM reviews WHERE job_id = ?', jobId) }, { rating: 4, comment: 'Bom' });
  // chamado fechado não aceita mensagens
  const m = await c.client.post(`/chamados/${jobId}/mensagens`, { body: 'oi' }, { headers: { accept: 'application/json' } });
  assert.equal(m.status, 400);
});

// =====================================================================
test('XSS: dados de usuário aparecem escapados em todas as telas, inclusive do admin', async () => {
  const payload = `x');alert(1);('<script>alert(2)</script><img src=x onerror=alert(3)>`;
  const u = await register(payload, 'cliente', 'xss@teste.com');
  await u.client.upload('/conta/pagamento', { payer_name: payload, receipt: png() });
  const pages = ['/admin', '/admin/pagamentos', `/admin/usuarios/${u.id}`, '/admin/usuarios', `/admin/usuarios?q=${encodeURIComponent('<script>')}`];
  for (const url of pages) {
    const r = await admin.get(url);
    assert.equal(r.status, 200, url);
    assert.ok(!r.text.includes('<script>alert(2)'), `script não escapado em ${url}`);
    assert.ok(!r.text.includes('<img src=x onerror'), `img não escapada em ${url}`);
    assert.doesNotMatch(r.text, /\son(submit|click|error|load)="/i, `handler inline em ${url}`);
  }
  // mensagem com HTML no chat
  const c = users['cliente1@teste.com'];
  const p = users['prestador2@teste.com'];
  const r = await c.client.upload('/chamados/novo', { provider_id: String(p.id), category_id: '1', title: '<b>Título</b> teste', description: '<script>alert(4)</script> descrição longa' });
  const id = r.location.split('/').pop();
  const page = await p.client.get(`/chamados/${id}`);
  assert.ok(!page.text.includes('<script>alert(4)'));
  assert.ok(page.text.includes('&lt;script&gt;alert(4)'));
});

test('redirecionamentos não levam para fora do site', async () => {
  const c = new Client();
  await c.get('/conta/painel'); // guarda returnTo
  const r = await c.get('/notificacoes/1/abrir');
  assert.ok(!/^\/\/|^https?:/i.test(r.location || ''), r.location);
  const helpers = require('../lib/helpers');
  for (const bad of ['//evil.com', '/\\evil.com', 'https://evil.com', '/\\/evil.com', ' /x', '/\t/evil.com', null, ['/x']]) {
    assert.equal(helpers.safePath(bad), null, String(bad));
  }
  assert.equal(helpers.safePath('/chamados/1?x=1'), '/chamados/1?x=1');
  const back = await users['prestador1@teste.com'].client.get('/chamados/novo?prestador=1', { headers: { referer: 'https://evil.com/phish' } });
  assert.equal(back.location, '/', 'Referer externo é ignorado');
});

test('notificações: usuário não abre nem marca notificação de outro', async () => {
  const p = users['prestador1@teste.com'];
  const n = q('SELECT id FROM notifications WHERE user_id = ? AND read_at IS NULL', p.id);
  assert.ok(n);
  const r = await users['intruso@teste.com'].client.get(`/notificacoes/${n.id}/abrir`);
  assert.equal(r.location, '/notificacoes');
  assert.equal(q('SELECT read_at FROM notifications WHERE id = ?', n.id).read_at, null);
});

// =====================================================================
test('admin: rotas inacessíveis para não-admins e ações sensíveis auditadas', async () => {
  const c = users['cliente1@teste.com'];
  for (const url of ['/admin', '/admin/pix', '/admin/pagamentos', '/admin/usuarios', `/admin/usuarios/${c.id}`, `/admin/verificacao/${c.id}`, '/ADMIN']) {
    assert.equal((await c.client.get(url)).status, 403, url);
  }
  for (const url of [`/admin/usuarios/${c.id}/senha`, `/admin/usuarios/${c.id}/isentar`, `/admin/usuarios/${c.id}/excluir`, '/admin/pix']) {
    assert.equal((await c.client.post(url, { key_type: 'cpf', key: '52998224725', name: 'X', city: 'Y', fee: '20' })).status, 403, url);
  }
  assert.equal(q(`SELECT value FROM settings WHERE key = 'pix_name'`).value, 'Recebedor');
  assert.equal((await new Client().get('/admin')).status, 302);
  // taxa abaixo do mínimo e chave inválida são recusadas
  assert.equal((await admin.post('/admin/pix', { key_type: 'cpf', key: '111.111.111-11', name: 'Recebedor', city: 'SP', fee: '25' })).status, 422);
  assert.equal((await admin.post('/admin/pix', { key_type: 'cpf', key: '529.982.247-25', name: 'Recebedor', city: 'SP', fee: '19,99' })).status, 422);
});

test('senha temporária do admin derruba as sessões do usuário; troca de senha derruba as outras sessões', async () => {
  const u = users['intruso@teste.com'];
  const other = new Client();
  assert.equal((await other.post('/entrar', { email: u.email, password: u.password })).status, 302);
  await new Promise(r => setTimeout(r, 5));
  assert.equal((await u.client.post('/conta/senha', { current: u.password, password: 'nova-senha-456', password2: 'nova-senha-456' })).status, 302);
  assert.equal((await u.client.get('/conta/painel')).status, 200, 'sessão que trocou a senha continua');
  assert.equal((await other.get('/conta/painel')).status, 302, 'outra sessão é encerrada');
  u.password = 'nova-senha-456';
  await new Promise(r => setTimeout(r, 5));
  await admin.post(`/admin/usuarios/${u.id}/senha`);
  assert.equal((await u.client.get('/conta/painel')).status, 302, 'senha redefinida pelo suporte encerra a sessão');
  const page = await admin.get(`/admin/usuarios/${u.id}`);
  const temp = page.text.match(/id="temp-pass"[^>]*value="([A-Za-z0-9]{12})"/)?.[1];
  assert.ok(temp, 'senha temporária exibida uma vez');
  assert.ok(!(await admin.get(`/admin/usuarios/${u.id}`)).text.includes(temp), 'e não aparece de novo');
  assert.ok(q(`SELECT 1 FROM admin_audit WHERE target_user_id = ? AND action = 'redefiniu a senha'`, u.id));
});

test('exclusão de conta: anonimiza, encerra negociações, apaga arquivos e impede login', async () => {
  const c = users['cliente1@teste.com'];
  const openJob = q(`SELECT id, provider_id FROM jobs WHERE client_id = ? AND status = 'negociacao'`, c.id);
  const files = q('SELECT doc_cpf, doc_selfie FROM users WHERE id = ?', c.id);
  assert.equal((await c.client.post('/conta/excluir', { password: 'errada', confirm: 'EXCLUIR' })).status, 422);
  assert.equal((await c.client.post('/conta/excluir', { password: c.password, confirm: 'EXCLUIR' })).status, 302);
  const row = q('SELECT * FROM users WHERE id = ?', c.id);
  assert.ok(row.deleted_at);
  assert.equal(row.name, 'Usuário removido');
  assert.equal(row.cpf, null);
  assert.equal(row.phone, null);
  assert.equal(q('SELECT status FROM jobs WHERE id = ?', openJob.id).status, 'cancelado');
  assert.ok(q('SELECT 1 FROM notifications WHERE user_id = ? AND job_id = ?', openJob.provider_id, openJob.id));
  assert.ok(q('SELECT 1 FROM reviews WHERE job_id = ?', jobId), 'avaliação do serviço concluído é preservada');
  await new Promise(r => setTimeout(r, 200));
  assert.ok(!fs.existsSync(path.join(ENV.UPLOADS_DIR, 'private', files.doc_cpf)));
  assert.ok(!fs.existsSync(path.join(ENV.UPLOADS_DIR, 'private', files.doc_selfie)));
  assert.equal((await new Client().post('/entrar', { email: c.email, password: c.password })).status, 401);
  assert.equal((await c.client.get('/conta/painel')).status, 302);
  // o e-mail e o CPF ficam livres para um novo cadastro
  assert.equal((await new Client().post('/cadastro', { name: 'Recadastro', email: c.email, password: '12345678', password2: '12345678', terms: 'on' })).status, 302);
});

test('exclusão bloqueada com serviço em andamento e para o último admin', async () => {
  const p = users['prestador2@teste.com'];
  const c = await onboard('Cliente Dois', 'cliente', 'cliente2@teste.com', 7);
  const r = await c.client.upload('/chamados/novo', { provider_id: String(p.id), category_id: '1', title: 'Pintura sala', description: 'Pintar a sala inteira, duas demãos' });
  const id = r.location.split('/').pop();
  await p.client.post(`/chamados/${id}/proposta`, { scope: 'Pintura completa da sala', price: '800' });
  const prop = q(`SELECT id FROM messages WHERE job_id = ? AND type = 'proposal'`, id);
  await c.client.post(`/chamados/${id}/proposta/${prop.id}/aceitar`);
  assert.equal((await p.client.post('/conta/excluir', { password: p.password, confirm: 'EXCLUIR' })).status, 422);
  assert.equal(q('SELECT deleted_at FROM users WHERE id = ?', p.id).deleted_at, null);
  assert.equal((await admin.post('/conta/excluir', { password: adminPassword, confirm: 'EXCLUIR' })).status, 422);
  const me = q(`SELECT id FROM users WHERE email = 'admin@teste.com'`);
  await admin.post(`/admin/usuarios/${me.id}/excluir`, { admin_password: adminPassword, confirm: 'admin@teste.com' });
  assert.equal(q('SELECT deleted_at FROM users WHERE id = ?', me.id).deleted_at, null);
});

test('limite de cadastros por IP', async () => {
  let last;
  for (let i = 0; i < 12; i++) {
    last = await new Client().post('/cadastro', { name: 'Conta em Massa', email: `massa${i}@teste.com`, password: '12345678', password2: '12345678', terms: 'on' });
    if (last.status === 429) break;
  }
  assert.equal(last.status, 429);
});

// =====================================================================
test('unidades: dinheiro, CPF e código PIX', () => {
  const h = require('../lib/helpers');
  const pix = require('../lib/pix');
  const cases = { '1.500': 150000, '1.234,56': 123456, '350': 35000, '12.5': 1250, '0,99': 99, '-5': null, 'abc': null, '': null, '1e5': null, '1.000.000,01': null };
  for (const [v, exp] of Object.entries(cases)) assert.equal(h.parseMoney(v), exp, v);
  assert.equal(h.isValidCPF('529.982.247-25'), true);
  assert.equal(h.isValidCPF('111.111.111-11'), false);
  for (const len of [20, 60, 77]) {
    const key = pix.normalizeKey('email', 'a'.repeat(len - 12) + '@exemplo.com');
    const code = pix.brCode({ key, name: 'Fulano de Tal', city: 'São Paulo', amountCents: 2500, txid: 'TAXA00000001', description: 'Inscricao Trampuu' });
    const acctLen = Number(code.slice(8, 10));
    assert.ok(code.startsWith('00020126') && acctLen <= 99, `campo 26 com ${acctLen}`);
    assert.equal(pix.crc16(code.slice(0, -4)), code.slice(-4));
  }
});

test('nenhuma requisição gerou erro 500 no servidor', () => {
  assert.deepEqual(serverErrors, []);
  assert.doesNotMatch(stderr, /\n\s+at /, 'stack trace no log:\n' + stderr);
});
