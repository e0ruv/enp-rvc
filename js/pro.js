/* ENP RVC · Free / Pro plan state, daily Free quota, Pro locks, low-quality MP3 export
   - Free: 하루 1회 사용 · 저음질(MP3 96 kbps) 저장 · 기본 프리셋 · 기본 가이드
   - ENP RVC Pro: 무제한 · 고음질 무손실(WAV) · 전체 프리셋 & 5단 믹싱 전체 기능 · 확장 가이드
   NOTE: 이 잠금은 클라이언트(localStorage) 기반 소프트 게이트입니다.
         서버/라이선스(Polar License Key) 검증이 붙기 전까지는 브라우저 안에서만 동작합니다. */
(function () {
  'use strict';
  const ENP = (window.ENP = window.ENP || {});
  const $ = id => document.getElementById(id);

  const POLAR_URL = 'https://buy.polar.sh/polar_cl_bvwEWr48znpkVRxnUSXq53okSCjd1yzLQEPXC1UBX4M';
  const PLAN_KEY = 'enp-rvc.plan.v1';            // 'free' | 'pro' (라이선스 연동 전까지는 free)
  const USAGE_KEY = 'enp-rvc.freeQuota.v1';      // JSON { date: 'YYYY-MM-DD', count: n }
  const FREE_PER_DAY = 1;
  const MP3_KBPS = 96;
  const MP3_RENDER_SR = 32000;                   // Free 렌더 샘플레이트 (저음질 프리뷰)

  /* ---------------- helpers ---------------- */
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, c => (
      { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
    ));
  }
  function toast(msg, kind, ms) {
    if (ENP.util && ENP.util.toast) ENP.util.toast(msg, kind || 'ok', ms);
  }
  function pad2(n) { return (n < 10 ? '0' : '') + n; }
  function today() {
    const d = new Date();
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
  }

  /* ---------------- plan / quota state ---------------- */
  function isPro() {
    try { return localStorage.getItem(PLAN_KEY) === 'pro'; } catch (e) { return false; }
  }
  function setPlan(plan) {
    try { localStorage.setItem(PLAN_KEY, plan === 'pro' ? 'pro' : 'free'); } catch (e) {}
    updateUI();
    try { window.dispatchEvent(new CustomEvent('enp-plan-change', { detail: { plan: isPro() ? 'pro' : 'free' } })); } catch (e) {}
  }
  function readUsage() {
    try {
      const raw = JSON.parse(localStorage.getItem(USAGE_KEY) || 'null');
      if (raw && raw.date === today()) {
        return { date: raw.date, count: Math.max(0, Math.min(FREE_PER_DAY, +raw.count || 0)) };
      }
    } catch (e) {}
    return { date: today(), count: 0 };
  }
  function writeUsage(u) {
    try { localStorage.setItem(USAGE_KEY, JSON.stringify({ date: today(), count: u.count })); } catch (e) {}
  }
  function usedToday() { return isPro() ? 0 : readUsage().count; }
  function remaining() { return isPro() ? Infinity : Math.max(0, FREE_PER_DAY - usedToday()); }

  /* 실행 전 확인 — 한도가 차 있으면 Pro 업그레이드 모달을 띄우고 false */
  function allowRun(label) {
    if (isPro()) return true;
    if (readUsage().count >= FREE_PER_DAY) {
      openUpgrade('daily', { label: label });
      return false;
    }
    return true;
  }
  function consumeRun() {
    if (isPro()) return;
    const u = readUsage();
    if (u.count >= FREE_PER_DAY) return;
    u.count += 1;
    writeUsage(u);
    updateUI();
  }
  function refundRun() {
    if (isPro()) return;
    const u = readUsage();
    if (u.count <= 0) return;
    u.count -= 1;
    writeUsage(u);
    updateUI();
  }

  /* ---------------- Pro modal ---------------- */
  const PRO_PERKS = [
    ['무제한 사용', '일일 횟수 제한 없음'],
    ['고음질 무손실(WAV) 내보내기', 'WAV 24-bit 48 kHz · 16-bit 44.1 kHz'],
    ['전체 프리셋 · 5단 믹싱 전체 기능', 'K-POP · 발라드 · 힙합/트랩 · 라이브 홀 + Tune · EQ · Comp · Space'],
    ['확장 가이드 · 스크립트 · 우선 워크플로우 업데이트', '새 분리 모델 · 믹싱 체인 · 스크립트 개선을 먼저']
  ];

  const FEATURES = {
    plan: {
      title: 'Free는 하루 1회, Pro는 무제한',
      desc: () => '지금은 Free 플랜 · 오늘 ' + usedToday() + '/' + FREE_PER_DAY + '회 사용 중입니다. Pro로 업그레이드하면 횟수 제한 없이 고음질 WAV와 전체 프리셋 · 5단 믹싱을 씁니다.'
    },
    daily: {
      title: '오늘의 무료 1회를 모두 사용했어요',
      desc: o => 'Free는 하루 1회만 분리 · 학습 · 변환을 실행할 수 있습니다' + (o.label ? ' (' + o.label + ')' : '') + '. 내일 다시 1회 열리고, Pro는 횟수 제한 없이 무제한으로 돌릴 수 있어요.'
    },
    wav: {
      title: '고음질 무손실 WAV 내보내기는 Pro 기능입니다',
      desc: o => 'Free는 저음질(MP3 96 kbps)로 저장됩니다' + (o.label ? ' (' + o.label + ')' : '') + '. Pro는 WAV 24-bit 48 kHz · 16-bit 44.1 kHz 무손실로 내보내고, 믹싱도 WAV로 렌더합니다.'
    },
    preset: {
      title: o => '‘' + (o.label || '선별') + '’ 프리셋은 Pro 기능입니다',
      desc: 'Free는 기본 프리셋만 쓸 수 있습니다. Pro는 모든 선별 프리셋과 Waves 스타일 5단 믹싱 전체 기능을 엽니다.'
    },
    automix: {
      title: 'MR 자동 매칭 믹싱은 Pro 기능입니다',
      desc: '보컬과 MR을 분석해 게인 · EQ · 컴프 · 리버브 · 키까지 한 번에 맞추는 자동 매칭은 Pro의 5단 믹싱 전체 기능에 포함됩니다.'
    },
    master: {
      title: '서버 정밀 마스터링은 Pro 기능입니다',
      desc: '오토튠 · 정밀 노이즈 제거가 들어간 GPU 서버 마스터링은 Pro의 5단 믹싱 전체 기능에 포함됩니다.'
    },
    module: {
      title: o => (o.label ? o.label.split(' / ')[0] + ' 모듈은 Pro 기능입니다' : '5단 믹싱 전체 기능은 Pro 기능입니다'),
      desc: 'Free는 기본 프리셋의 믹싱 체인을 그대로 듣고 렌더할 수 있습니다. Pro는 Tune · EQ · Comp · Space 모듈을 직접 만집니다.'
    }
  };

  function proModalHTML(title, desc) {
    const perks = PRO_PERKS.map(p =>
      '<li><b>' + esc(p[0]) + '</b>' + esc(p[1]) + '</li>').join('');
    return '<div class="pro-modal">' +
      '<div class="pro-modal-kicker"><span class="lock-badge">🔒 Pro</span> 잠긴 기능</div>' +
      '<h4 class="pro-modal-title">' + esc(title) + '</h4>' +
      '<p class="pro-modal-desc">' + esc(desc) + '</p>' +
      '<ul class="pro-modal-perks">' + perks + '</ul>' +
      '<div class="pro-modal-price"><b>₩11,900</b><span>/ 월 · VAT 포함</span></div>' +
      '<a class="btn btn-primary btn-block pro-modal-cta" href="' + POLAR_URL + '" target="_blank" rel="noopener noreferrer">Pro 구독 시작하기</a>' +
      '<p class="pro-modal-note">월 11,900원 정기 결제 (VAT 포함) · 언제든 해지 가능 · Polar 결제 (카카오페이·네이버페이·국내카드 지원)</p>' +
      '<p class="price-partner">제휴 전용 링크 이용 시 14일 무료 체험 혜택 적용</p>' +
      '</div>';
  }

  function openUpgrade(feature, opts) {
    const o = opts || {};
    const f = FEATURES[feature] || FEATURES.plan;
    const title = typeof f.title === 'function' ? f.title(o) : f.title;
    const desc = typeof f.desc === 'function' ? f.desc(o) : f.desc;
    const modal = $('modal'), body = $('modalBody'), mt = $('modalTitle');
    if (!modal || !body) return;
    if (mt) mt.textContent = 'ENP RVC Pro 업그레이드';
    body.innerHTML = proModalHTML(title, desc);
    body.scrollTop = 0;
    modal.hidden = false;
    document.body.style.overflow = 'hidden';
    const closeBtn = $('modalClose');
    if (closeBtn && closeBtn.focus) { try { closeBtn.focus({ preventScroll: true }); } catch (e) {} }
  }

  /* ---------------- UI sync ---------------- */
  function updateUI() {
    const pro = isPro();
    const used = pro ? 0 : usedToday();
    const maxed = !pro && used >= FREE_PER_DAY;
    document.body.classList.toggle('is-pro', pro);
    document.body.classList.toggle('is-free', !pro);
    document.body.dataset.plan = pro ? 'pro' : 'free';

    const pill = $('planPill');
    if (pill) {
      pill.dataset.plan = pro ? 'pro' : 'free';
      pill.dataset.used = pro ? 'unlimited' : (maxed ? 'max' : 'ok');
      const t = $('planPillText');
      if (t) t.textContent = pro ? 'Pro · 무제한'
        : (maxed ? 'Free · 오늘 1/1회 사용 완료' : 'Free · 오늘 ' + used + '/1회 사용');
    }
    const note = $('planBarNote');
    if (note) note.textContent = pro ? '무제한 · 고음질 WAV · 전체 프리셋 · 5단 믹싱 전체 기능'
      : '하루 1회 · 저음질(MP3) 저장 · 기본 프리셋';

    document.querySelectorAll('.run-lock').forEach(el => { el.hidden = !maxed; });

    const sel = $('mixFormat');
    if (sel) {
      sel.disabled = !pro;
      if (!pro) sel.value = 'mp3';
      else if (sel.value === 'mp3') sel.value = (ENP.app && ENP.app.state && ENP.app.state.params && ENP.app.state.params.format) || 'wav24';
    }
    const rb = $('btnRender');
    if (rb) rb.textContent = pro ? 'WAV 렌더' : 'MP3 렌더';
  }

  /* ---------------- MP3 (Free low-quality export) ---------------- */
  function encodeMP3(audioBuffer, kbps) {
    return new Promise(async (resolve, reject) => {
      try {
        const lame = window.lamejs;
        if (!lame || !lame.Mp3Encoder) throw new Error('MP3 인코더를 불러오지 못했습니다.');
        const ch = Math.min(2, audioBuffer.numberOfChannels || 1);
        const sr = audioBuffer.sampleRate;
        const rate = kbps || MP3_KBPS;
        const enc = new lame.Mp3Encoder(ch, sr, rate);
        const len = audioBuffer.length;
        const left = audioBuffer.getChannelData(0);
        const right = ch > 1 ? audioBuffer.getChannelData(1) : null;
        const block = 1152;
        const chunks = [];
        let l16 = null, r16 = null;
        let n = 0;
        for (let i = 0; i < len; i += block) {
          const m = Math.min(block, len - i);
          if (!l16 || l16.length !== m) {
            l16 = new Int16Array(m);
            r16 = ch > 1 ? new Int16Array(m) : null;
          }
          for (let j = 0; j < m; j++) {
            let s = left[i + j];
            s = s > 1 ? 1 : s < -1 ? -1 : s;
            l16[j] = s < 0 ? Math.round(s * 32768) : Math.round(s * 32767);
            if (ch > 1) {
              let s2 = right[i + j];
              s2 = s2 > 1 ? 1 : s2 < -1 ? -1 : s2;
              r16[j] = s2 < 0 ? Math.round(s2 * 32768) : Math.round(s2 * 32767);
            }
          }
          const buf = ch > 1 ? enc.encodeBuffer(l16, r16) : enc.encodeBuffer(l16);
          if (buf && buf.length) chunks.push(new Uint8Array(buf)); // copy — lamejs reuses its internal buffer
          n++;
          if ((n % 240) === 0) await new Promise(r => setTimeout(r, 0)); // keep UI responsive on long tracks
        }
        const end = enc.flush();
        if (end && end.length) chunks.push(new Uint8Array(end));
        resolve(new Blob(chunks, { type: 'audio/mpeg' }));
      } catch (e) { reject(e); }
    });
  }

  function mp3Name(name) {
    const s = String(name || 'audio.wav');
    return /\.wav$/i.test(s) ? s.replace(/\.wav$/i, '.mp3') : s.replace(/\.[a-z0-9]+$/i, '') + '.mp3';
  }

  function triggerDownload(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.rel = 'noopener';
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 15000);
  }

  async function exportLow(url, name) {
    if (!url) throw new Error('저장할 결과가 없습니다.');
    const r = await fetch(url);
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const ab = await r.arrayBuffer();
    let ctx = (ENP.app && ENP.app.engine && ENP.app.engine.ctx) || null;
    if (!ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      ctx = new AC();
    }
    const buf = await ctx.decodeAudioData(ab.slice(0));
    const blob = await encodeMP3(buf, MP3_KBPS);
    triggerDownload(blob, mp3Name(name));
    return blob;
  }

  async function runLowExport(el) {
    if (el.dataset.busy) return;
    let url = el.dataset.lowUrl || '';
    let name = el.dataset.lowName || '';
    if (el.dataset.lowFrom) {
      const src = $(el.dataset.lowFrom);
      if (!src || !src.href) return toast('저장할 결과가 없습니다.', 'err');
      url = src.href;
      name = src.download || name || 'audio.wav';
    }
    el.dataset.busy = '1';
    const prev = el.textContent;
    el.textContent = 'MP3 변환 중…';
    try {
      await exportLow(url, name);
      toast('저음질 MP3로 저장했습니다 · 고음질 WAV는 Pro', 'ok', 3200);
    } catch (err) {
      toast('MP3 저장 실패: ' + err.message, 'err', 4200);
    } finally {
      delete el.dataset.busy;
      el.textContent = prev;
    }
  }

  /* ---------------- Pro lock interception (capture phase) ---------------- */
  document.addEventListener('click', e => {
    const t = e.target;
    if (!t || !t.closest) return;
    if (!isPro()) {
      const exp = t.closest('[data-pro-export]');
      if (exp) {
        e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation();
        openUpgrade(exp.dataset.proExport || 'wav', { label: exp.dataset.proLabel });
        return;
      }
      const locked = t.closest('[data-pro]');
      if (locked) {
        e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation();
        openUpgrade(locked.dataset.pro || 'plan', { label: locked.dataset.proLabel });
        return;
      }
      const low = t.closest('[data-low-from], [data-low-url]');
      if (low) {
        e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation();
        runLowExport(low);
        return;
      }
    }
  }, true);

  window.addEventListener('storage', e => {
    if (!e || e.key === PLAN_KEY || e.key === USAGE_KEY || e.key === null) updateUI();
  });

  /* ---------------- boot ---------------- */
  function init() {
    const pill = $('planPill');
    if (pill) pill.addEventListener('click', () => openUpgrade('plan'));
    const up = $('planUpLink');
    if (up) up.addEventListener('click', () => openUpgrade('plan'));
    updateUI();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();

  ENP.pro = {
    POLAR_URL,
    PLAN_KEY,
    USAGE_KEY,
    FREE_PER_DAY,
    MP3_KBPS,
    MP3_RENDER_SR,
    today,
    isPro,
    setPlan,
    usedToday,
    remaining,
    allowRun,
    consumeRun,
    refundRun,
    openUpgrade,
    updateUI,
    encodeMP3,
    exportLow,
    mp3Name
  };
})();
