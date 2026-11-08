// PIX: validação de chave, geração do "copia e cola" (BR Code / EMV) e QR Code, e configuração da taxa.
const QRCode = require('qrcode');
const { getSetting } = require('../db');
const { onlyDigits, isValidCPF } = require('./helpers');

const MIN_FEE_CENTS = 2000; // taxa mínima de R$ 20,00

const KEY_TYPES = {
  cpf: 'CPF', cnpj: 'CNPJ', email: 'E-mail', telefone: 'Telefone', aleatoria: 'Chave aleatória',
};

function isValidCNPJ(value) {
  const c = onlyDigits(value);
  if (c.length !== 14 || /^(\d)\1{13}$/.test(c)) return false;
  const calc = len => {
    const w = len === 12 ? [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2] : [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2];
    const sum = w.reduce((acc, n, i) => acc + n * Number(c[i]), 0);
    const r = sum % 11;
    return r < 2 ? 0 : 11 - r;
  };
  return calc(12) === Number(c[12]) && calc(13) === Number(c[13]);
}

// Normaliza a chave para o formato exigido pelo PIX. Retorna null se inválida.
function normalizeKey(type, raw) {
  const v = String(raw || '').trim();
  switch (type) {
    case 'cpf': return isValidCPF(v) ? onlyDigits(v) : null;
    case 'cnpj': return isValidCNPJ(v) ? onlyDigits(v) : null;
    case 'email': return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v) && v.length <= 77 ? v.toLowerCase() : null;
    case 'telefone': {
      let d = onlyDigits(v);
      if (d.length === 10 || d.length === 11) d = '55' + d;
      return /^55\d{10,11}$/.test(d) ? '+' + d : null;
    }
    case 'aleatoria': {
      const k = v.toLowerCase();
      return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(k) ? k : null;
    }
    default: return null;
  }
}

// Remove acentos e caracteres fora do padrão aceito pelo BR Code
function sanitize(text, max) {
  return String(text || '').normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[^A-Za-z0-9 $%*+\-./:]/g, '').trim().slice(0, max).toUpperCase();
}

function crc16(payload) {
  let crc = 0xffff;
  for (let i = 0; i < payload.length; i++) {
    crc ^= payload.charCodeAt(i) << 8;
    for (let b = 0; b < 8; b++) crc = crc & 0x8000 ? (crc << 1) ^ 0x1021 : crc << 1;
    crc &= 0xffff;
  }
  return crc.toString(16).toUpperCase().padStart(4, '0');
}

const tlv = (id, value) => id + String(value.length).padStart(2, '0') + value;

// Gera o código "PIX copia e cola" com valor e identificador (txid) fixos
function brCode({ key, name, city, amountCents, txid, description }) {
  // O campo 26 (conta) tem no máximo 99 caracteres: com chaves longas (e-mail de até 77),
  // a descrição é encurtada ou omitida para o código continuar válido nos apps bancários.
  let account = tlv('00', 'br.gov.bcb.pix') + tlv('01', key);
  const room = 99 - account.length - 4;
  const desc = description && room > 0 ? sanitize(description, Math.min(40, room)) : '';
  if (desc) account += tlv('02', desc);
  if (account.length > 99) throw new Error('Chave PIX longa demais para gerar o código.');
  const payload = tlv('00', '01')
    + tlv('26', account)
    + tlv('52', '0000')
    + tlv('53', '986')
    + tlv('54', (amountCents / 100).toFixed(2))
    + tlv('58', 'BR')
    + tlv('59', sanitize(name, 25) || 'RECEBEDOR')
    + tlv('60', sanitize(city, 15) || 'BRASIL')
    + tlv('62', tlv('05', txid.replace(/[^A-Za-z0-9]/g, '').slice(0, 25) || '***'))
    + '6304';
  return payload + crc16(payload);
}

function pixConfig() {
  const fee = Number(getSetting('fee_cents', MIN_FEE_CENTS));
  return {
    keyType: getSetting('pix_key_type', ''),
    key: getSetting('pix_key', ''),
    name: getSetting('pix_name', ''),
    city: getSetting('pix_city', ''),
    feeCents: Math.max(MIN_FEE_CENTS, Number.isFinite(fee) ? fee : MIN_FEE_CENTS),
    keyLabel: KEY_TYPES[getSetting('pix_key_type', '')] || 'chave',
    ready: Boolean(getSetting('pix_key') && getSetting('pix_name') && getSetting('pix_city')),
  };
}

const txidFor = userId => 'TAXA' + String(userId).padStart(8, '0');

async function paymentInfo(userId, appName) {
  const cfg = pixConfig();
  if (!cfg.ready) return { ...cfg, code: null, qr: null };
  const txid = txidFor(userId);
  const code = brCode({ key: cfg.key, name: cfg.name, city: cfg.city, amountCents: cfg.feeCents, txid, description: `Inscricao ${appName}` });
  const qr = await QRCode.toDataURL(code, { margin: 1, width: 280, errorCorrectionLevel: 'M' });
  return { ...cfg, txid, code, qr };
}

module.exports = { MIN_FEE_CENTS, KEY_TYPES, normalizeKey, brCode, crc16, pixConfig, paymentInfo, txidFor };
