// Utilidades globais: máscaras, CEP, preview de avatar, lightbox, contador de notificações
(function () {
  const masks = {
    cpf: v => v.replace(/\D/g, '').slice(0, 11).replace(/(\d{3})(\d)/, '$1.$2').replace(/(\d{3})(\d)/, '$1.$2').replace(/(\d{3})(\d{1,2})$/, '$1-$2'),
    cep: v => v.replace(/\D/g, '').slice(0, 8).replace(/(\d{5})(\d)/, '$1-$2'),
    phone: v => {
      const d = v.replace(/\D/g, '').slice(0, 11);
      if (d.length <= 10) return d.replace(/(\d{2})(\d)/, '($1) $2').replace(/(\d{4})(\d)/, '$1-$2');
      return d.replace(/(\d{2})(\d)/, '($1) $2').replace(/(\d{5})(\d)/, '$1-$2');
    },
  };
  document.querySelectorAll('[data-mask]').forEach(el => {
    const fn = masks[el.dataset.mask];
    el.value = fn(el.value);
    el.addEventListener('input', () => { el.value = fn(el.value); });
  });

  // Autopreenchimento de endereço via ViaCEP
  document.querySelectorAll('[data-cep]').forEach(el => {
    el.addEventListener('blur', async () => {
      const cep = el.value.replace(/\D/g, '');
      if (cep.length !== 8) return;
      try {
        const r = await fetch(`https://viacep.com.br/ws/${cep}/json/`);
        const d = await r.json();
        if (d.erro) return;
        const f = el.form;
        const set = (n, v) => { if (f[n] && v && !f[n].value) f[n].value = v; };
        set('street', d.logradouro); set('neighborhood', d.bairro); set('city', d.localidade);
        if (f.state && d.uf) f.state.value = d.uf;
        f.number?.focus();
      } catch (e) { /* offline: preenchimento manual */ }
    });
  });

  // Preview da foto de perfil
  document.querySelectorAll('input[data-preview]').forEach(input => {
    input.addEventListener('change', () => {
      const file = input.files[0];
      if (!file) return;
      const target = document.querySelector(input.dataset.preview);
      const img = document.createElement('img');
      img.className = 'avatar'; img.style.width = img.style.height = '80px';
      img.src = URL.createObjectURL(file);
      target.replaceChildren(img);
    });
  });

  // Lightbox para imagens (delegação: funciona com mensagens carregadas depois)
  document.addEventListener('click', e => {
    const a = e.target.closest('[data-lightbox]');
    const modalEl = document.getElementById('lightbox');
    if (!a || !modalEl) return;
    e.preventDefault();
    modalEl.querySelector('img').src = a.getAttribute('href');
    modalEl.querySelector('.modal-title').textContent = a.dataset.lightbox;
    bootstrap.Modal.getOrCreateInstance(modalEl).show();
  });

  // Atualiza o sino de notificações periodicamente
  const badge = document.getElementById('notif-badge');
  if (badge) {
    setInterval(async () => {
      if (document.hidden) return;
      try {
        const r = await fetch('/notificacoes/contador', { headers: { Accept: 'application/json' } });
        if (!r.ok) return;
        const { unread } = await r.json();
        badge.textContent = unread;
        badge.classList.toggle('d-none', !unread);
      } catch (e) { /* ignora */ }
    }, 15000);
  }
})();

// Botões "copiar" (ex.: PIX copia e cola)
document.addEventListener('click', async e => {
  const btn = e.target.closest('[data-copy]');
  if (!btn) return;
  const input = document.querySelector(btn.dataset.copy);
  try { await navigator.clipboard.writeText(input.value); }
  catch { input.select(); document.execCommand('copy'); }
  const original = btn.innerHTML;
  btn.innerHTML = '<i class="bi bi-check2"></i> Copiado!';
  setTimeout(() => { btn.innerHTML = original; }, 2000);
});

// Confirmações (substitui os atributos onsubmit/onclick inline, bloqueados pela CSP).
// O texto vem de data-confirm e é exibido como texto puro — nunca executado como código.
document.addEventListener('submit', e => {
  const form = e.target.closest('form[data-confirm]');
  if (form && !confirm(form.dataset.confirm)) e.preventDefault();
});
document.addEventListener('click', e => {
  const btn = e.target.closest('button[data-confirm], input[type=submit][data-confirm]');
  if (btn && !confirm(btn.dataset.confirm)) e.preventDefault();
});

// Linhas clicáveis (data-href) — apenas caminhos internos
document.addEventListener('click', e => {
  const row = e.target.closest('[data-href]');
  if (!row || e.target.closest('a, button, input, form')) return;
  const href = row.dataset.href;
  if (/^\/(?![\/\\])/.test(href)) location.href = href;
});

// Prévia do valor que o cliente vai pagar (serviço + taxa da plataforma) ao digitar o valor do serviço
function parseBRL(s) {
  s = String(s || '').trim().replace(/^R\$\s*/i, '').replace(/\s+/g, '');
  if (/^\d{1,3}(\.\d{3})+(,\d{1,2})?$/.test(s)) s = s.replace(/\./g, '').replace(',', '.');
  else if (/^\d+,\d{1,2}$/.test(s)) s = s.replace(',', '.');
  else if (!/^\d+(\.\d{1,2})?$/.test(s)) return null;
  const n = Math.round(Number(s) * 100);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}
document.addEventListener('input', e => {
  const input = e.target.closest('[data-fee-percent]');
  if (!input) return;
  const out = document.querySelector(input.dataset.feeTarget);
  if (!out) return;
  const cents = parseBRL(input.value);
  const pct = Number(input.dataset.feePercent);
  const brl = c => (c / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
  if (!cents) { out.textContent = `Você recebe o valor integral. O cliente paga o valor + ${pct}% de taxa da plataforma.`; return; }
  const fee = Math.round(cents * pct / 100);
  out.textContent = `Você recebe ${brl(cents)}. O cliente paga ${brl(cents + fee)} (taxa da plataforma: ${brl(fee)}).`;
});
