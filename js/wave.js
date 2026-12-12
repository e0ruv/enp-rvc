/* ENP RVC · shared helpers: formatting, audio decode, waveform drawing */
(function () {
  'use strict';
  const ENP = (window.ENP = window.ENP || {});

  const util = {
    fmtTime(sec) {
      if (!isFinite(sec) || sec < 0) sec = 0;
      const m = Math.floor(sec / 60);
      const s = sec - m * 60;
      return m + ':' + (s < 10 ? '0' : '') + s.toFixed(1);
    },
    fmtBytes(n) {
      if (!n) return '0 B';
      const u = ['B', 'KB', 'MB', 'GB'];
      let i = 0;
      while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
      return (n < 10 && i > 0 ? n.toFixed(1) : Math.round(n)) + ' ' + u[i];
    },
    dbToGain(db) { return Math.pow(10, db / 20); },
    gainToDb(g) { return 20 * Math.log10(Math.max(g, 1e-9)); },
    clamp(v, a, b) { return Math.min(b, Math.max(a, v)); },
    round(v, d) { const p = Math.pow(10, d || 0); return Math.round(v * p) / p; },
    el(id) { return document.getElementById(id); },
    esc(s) {
      return String(s == null ? '' : s).replace(/[&<>"']/g, c => (
        { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
      ));
    },
    toast(msg, kind, ms) {
      const wrap = util.el('toastWrap');
      if (!wrap) return;
      while (wrap.children.length >= 2) wrap.removeChild(wrap.firstChild);
      const t = document.createElement('div');
      t.className = 'toast' + (kind ? ' ' + kind : '');
      t.textContent = msg;
      wrap.appendChild(t);
      setTimeout(() => {
        t.style.transition = 'opacity .25s, transform .25s';
        t.style.opacity = '0';
        t.style.transform = 'translateY(6px)';
        setTimeout(() => t.remove(), 260);
      }, ms || 2600);
    },
    downloadBlob(blob, name) {
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = name;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 4000);
    },
    setRangeFill(input) {
      if (!input) return;
      const min = +input.min || 0, max = +input.max || 100, v = +input.value;
      const p = ((v - min) / (max - min)) * 100;
      input.style.setProperty('--fill', p + '%');
    },
    async postJSON(url, body, timeout) {
      const ctl = new AbortController();
      const to = setTimeout(() => ctl.abort(), timeout || 12000);
      try {
        const r = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body || {}),
          signal: ctl.signal
        });
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return await r.json();
      } finally { clearTimeout(to); }
    }
  };

  /* ---- peak extraction (per channel mix) ---- */
  function peaks(buffer, buckets) {
    const n = buckets || 320;
    const chCount = Math.min(buffer.numberOfChannels, 2);
    const len = buffer.length;
    const step = Math.max(1, Math.floor(len / n));
    const out = new Float32Array(n);
    for (let c = 0; c < chCount; c++) {
      const d = buffer.getChannelData(c);
      for (let i = 0; i < n; i++) {
        const start = i * step;
        const end = Math.min(len, start + step);
        let peak = 0;
        for (let j = start; j < end; j += 1) {
          const v = d[j] < 0 ? -d[j] : d[j];
          if (v > peak) peak = v;
        }
        if (peak > out[i]) out[i] = peak;
      }
    }
    // soft normalize so quiet tracks stay visible
    let max = 0;
    for (let i = 0; i < n; i++) if (out[i] > max) max = out[i];
    if (max > 0) {
      const g = Math.min(1 / max, 6);
      for (let i = 0; i < n; i++) out[i] = Math.min(1, out[i] * g);
    }
    return out;
  }

  function drawWave(canvas, data, opts) {
    if (!canvas) return;
    const o = opts || {};
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const rect = canvas.getBoundingClientRect();
    const w = Math.max(60, Math.round(rect.width || canvas.clientWidth || 300));
    const h = Math.max(30, Math.round(rect.height || canvas.clientHeight || 76));
    if (canvas.width !== w * dpr || canvas.height !== h * dpr) {
      canvas.width = w * dpr; canvas.height = h * dpr;
    }
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const mid = h / 2;
    // grid
    ctx.strokeStyle = 'rgba(255,255,255,.055)';
    ctx.lineWidth = 1;
    for (let i = 1; i < 4; i++) {
      const y = (h / 4) * i;
      ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke();
    }

    if (!data || !data.length) {
      ctx.strokeStyle = 'rgba(255,255,255,.18)';
      ctx.beginPath(); ctx.moveTo(0, mid); ctx.lineTo(w, mid); ctx.stroke();
      return;
    }

    const grad = ctx.createLinearGradient(0, 0, w, 0);
    if (o.muted) {
      grad.addColorStop(0, 'rgba(160,168,190,.85)');
      grad.addColorStop(1, 'rgba(110,118,140,.75)');
    } else {
      grad.addColorStop(0, '#c4b5fd');
      grad.addColorStop(0.55, '#a78bfa');
      grad.addColorStop(1, '#22d3ee');
    }
    ctx.fillStyle = grad;

    const bar = 2;
    const gap = 1;
    const step = bar + gap;
    const count = Math.max(1, Math.floor(w / step));
    for (let i = 0; i < count; i++) {
      const idx = Math.floor((i / count) * data.length);
      const v = data[idx] || 0;
      const bh = Math.max(1.5, v * (h - 8));
      const x = i * step;
      const y = mid - bh / 2;
      const r = Math.min(bar / 2, 1);
      ctx.beginPath();
      if (ctx.roundRect) ctx.roundRect(x, y, bar, bh, r);
      else ctx.rect(x, y, bar, bh);
      ctx.fill();
    }
    // playhead
    if (o.progress > 0) {
      const px = Math.min(w, Math.max(0, o.progress * w));
      ctx.fillStyle = 'rgba(255,255,255,.55)';
      ctx.fillRect(px, 2, 1.5, h - 4);
    }
  }

  ENP.util = util;
  ENP.Wave = { peaks, draw: drawWave };
})();
