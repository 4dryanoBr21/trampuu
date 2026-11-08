// Chat do chamado: envio assíncrono + polling de novas mensagens
(function () {
  const chat = document.getElementById('chat');
  if (!chat) return;
  const jobId = chat.dataset.job;
  let lastId = Number(chat.dataset.lastId);
  const state = chat.dataset.state;
  const scrollDown = () => { chat.scrollTop = chat.scrollHeight; };
  scrollDown();
  chat.querySelectorAll('img').forEach(img => img.addEventListener('load', scrollDown, { once: true }));

  let polling = false;
  async function poll() {
    if (polling) return;
    polling = true;
    try {
      const r = await fetch(`/chamados/${jobId}/mensagens?after=${lastId}`, { headers: { Accept: 'application/json' } });
      if (!r.ok) return;
      const data = await r.json();
      // Mudou o status do chamado ou de uma proposta? Recarrega para atualizar as ações.
      if (data.stateKey !== state) { location.reload(); return; }
      if (data.html) {
        const nearBottom = chat.scrollHeight - chat.scrollTop - chat.clientHeight < 120;
        chat.insertAdjacentHTML('beforeend', data.html);
        chat.querySelectorAll('img').forEach(img => img.addEventListener('load', () => nearBottom && scrollDown(), { once: true }));
        if (nearBottom) scrollDown();
      }
      lastId = data.lastId;
    } catch (e) { /* rede instável: tenta de novo */ }
    finally { polling = false; }
  }
  setInterval(() => { if (!document.hidden) poll(); }, 3000);

  const form = document.getElementById('composer');
  if (form) {
    const textarea = form.querySelector('textarea');
    const fileInput = form.querySelector('input[type=file]');
    const preview = document.getElementById('attach-preview');
    const button = form.querySelector('button');

    textarea.addEventListener('input', () => { textarea.style.height = 'auto'; textarea.style.height = textarea.scrollHeight + 'px'; });
    textarea.addEventListener('keydown', e => {
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); form.requestSubmit(); }
    });
    fileInput.addEventListener('change', () => {
      const n = fileInput.files.length;
      preview.innerHTML = n ? `<i class="bi bi-paperclip"></i> ${n} arquivo${n > 1 ? 's' : ''} selecionado${n > 1 ? 's' : ''} <a href="#" id="clear-files">remover</a>` : '';
    });
    preview.addEventListener('click', e => {
      if (e.target.id === 'clear-files') { e.preventDefault(); fileInput.value = ''; preview.innerHTML = ''; }
    });

    form.addEventListener('submit', async e => {
      e.preventDefault();
      if (!textarea.value.trim() && !fileInput.files.length) return;
      button.disabled = true;
      try {
        const r = await fetch(form.action, { method: 'POST', body: new FormData(form), headers: { Accept: 'application/json' } });
        const data = await r.json().catch(() => ({}));
        if (!r.ok) { alert(data.error || data.message || 'Não foi possível enviar.'); return; }
        form.reset(); preview.innerHTML = ''; textarea.style.height = 'auto';
        await poll();
        scrollDown();
      } finally { button.disabled = false; textarea.focus(); }
    });
  }

  // GPS opcional ao compartilhar localização
  const gps = document.getElementById('use-gps');
  if (gps) {
    const lf = document.getElementById('location-form');
    const status = document.getElementById('gps-status');
    gps.addEventListener('change', () => {
      lf.lat.value = lf.lng.value = '';
      if (!gps.checked) { status.textContent = ''; return; }
      if (!navigator.geolocation) { status.textContent = 'Seu navegador não suporta GPS.'; gps.checked = false; return; }
      status.textContent = 'Obtendo localização…';
      navigator.geolocation.getCurrentPosition(
        p => { lf.lat.value = p.coords.latitude; lf.lng.value = p.coords.longitude; status.textContent = `Ponto capturado (precisão ~${Math.round(p.coords.accuracy)} m).`; },
        () => { status.textContent = 'Não foi possível obter a localização.'; gps.checked = false; },
        { enableHighAccuracy: true, timeout: 10000 }
      );
    });
  }
})();
