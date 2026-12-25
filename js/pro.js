/* ENP RVC · Free / Pro plan state, daily Free quota, Pro locks, low-quality MP3 export, Polar license key
   - Free: 하루 1회 사용 · 저음질(MP3 96 kbps) 저장 · 기본 프리셋 · 기본 가이드
   - ENP RVC Pro: 무제한 · 고음질 무손실(WAV) · 전체 프리셋 & 5단 믹싱 전체 기능 · 확장 가이드
   - Pro는 Polar 라이선스 키(ENPRVC-...)를 공개 검증 엔드포인트로 확인해 잠금 해제합니다.
   NOTE: 키 검증은 Polar API가 실제로 수행하지만, 믹싱 엔진은 브라우저(Web Audio)에서 돌기 때문에
         UI 잠금은 클라이언트(localStorage) 기반 소프트 게이트입니다. 서버에서 강제되지 않으며,
         저장소·사이트에는 어떤 비밀 토큰도 넣지 않습니다(공개 org/benefit ID만 사용). */
(function () {
  'use strict';
  const ENP = (window.ENP = window.ENP || {});
  const $ = id => document.getElementById(id);

  const POLAR_URL = 'https://buy.polar.sh/polar_cl_bvwEWr48znpkVRxnUSXq53okSCjd1yzLQEPXC1UBX4M';
  /* Polar 공개 라이선스 키 검증 (정적 클라이언트용 · API 토큰 불필요 · 공개 ID만 사용) */
  const POLAR_VALIDATE_URL = 'https://api.polar.sh/v1/customer-portal/license-keys/validate';
  const POLAR_ORG_ID = 'e5244026-d490-4296-9a49-d43aa5fe7782';
  const POLAR_BENEFIT_ID = '524709b2-4ffe-4b0a-be89-e2de5713fb16';
  const PLAN_KEY = 'enp-rvc.plan.v1';            // 'free' | 'pro' (마지막으로 인증된 상태 캐시)
  const LICENSE_KEY = 'enp-rvc.licenseKey.v1';   // 인증된 Polar 라이선스 키 (평문 키 · 브라우저에만 저장)
  const LICENSE_DISPLAY_KEY = 'enp-rvc.licenseDisplay.v1'; // 화면용 마스킹 키 (ENPRVC-••••-XXXX)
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
  function closeModal() {
    const m = $('modal');
    if (m) m.hidden = true;
    document.body.style.overflow = '';
  }

  /* ---------------- Polar license key ---------------- */
  function readLicenseKey() {
    try { return (localStorage.getItem(LICENSE_KEY) || '').trim(); } catch (e) { return ''; }
  }
  function readDisplayKey() {
    try { return (localStorage.getItem(LICENSE_DISPLAY_KEY) || '').trim(); } catch (e) { return ''; }
  }
  function writeLicenseKey(key, display) {
    try {
      localStorage.setItem(LICENSE_KEY, key);
      if (display) localStorage.setItem(LICENSE_DISPLAY_KEY, display);
      else localStorage.removeItem(LICENSE_DISPLAY_KEY);
    } catch (e) {}
  }
  function clearLicenseKey() {
    try { localStorage.removeItem(LICENSE_KEY); localStorage.removeItem(LICENSE_DISPLAY_KEY); } catch (e) {}
  }
  /* 화면에는 절대 전체 키를 보여주지 않습니다: ENPRVC-••••-XXXX (마지막 4자리만) */
  function maskKey(key) {
    const k = String(key || '').trim().toUpperCase();
    if (!k) return '';
    const parts = k.split('-');
    if (parts.length >= 2) {
      const tail = parts[parts.length - 1].slice(-4);
      return parts[0] + '-••••-' + tail;
    }
    return k.slice(0, 4) + '••••' + k.slice(-4);
  }
  function normalizeKey(raw) {
    return String(raw == null ? '' : raw).trim().replace(/\s+/g, '').toUpperCase();
  }
  /* 실제 Polar 공개 검증 API 호출.
     반환: { state: 'granted' | 'invalid' | 'network' | 'error', status, data } */
  async function validateLicenseKey(rawKey) {
    const key = normalizeKey(rawKey);
    if (!key) return { state: 'invalid', status: 0, data: null };
    let res;
    try {
      res = await fetch(POLAR_VALIDATE_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
        body: JSON.stringify({
          key: key,
          organization_id: POLAR_ORG_ID,
          benefit_id: POLAR_BENEFIT_ID
        })
      });
    } catch (e) {
      return { state: 'network', status: 0, data: null, error: (e && e.message) || String(e) };
    }
    let data = null;
    try { data = await res.json(); } catch (e) {}
    if (res.ok && data && data.status === 'granted') return { state: 'granted', status: res.status, data: data };
    if (res.status === 404 || res.status === 400 || res.status === 422 ||
        (res.ok && data && typeof data.status === 'string' && data.status !== 'granted')) {
      return { state: 'invalid', status: res.status, data: data };
    }
    return { state: 'error', status: res.status, data: data };
  }
  /* 사용자가 입력한 키를 검증하고, 통과하면 저장 + Pro 활성화 */
  async function verifyLicenseKey(rawKey) {
    const key = normalizeKey(rawKey);
    const r = await validateLicenseKey(key);
    if (r.state === 'granted') {
      const masked = maskKey(key);
      writeLicenseKey(key, masked);
      setPlan('pro');
      return { ok: true, masked: masked, data: r.data };
    }
    return { ok: false, state: r.state, status: r.status, data: r.data };
  }
  function revokeLicense() {
    clearLicenseKey();
    setPlan('free');
  }
  /* 앱을 열 때 저장된 키를 조용히 재검증.
     - granted: Pro 유지 / 복구
     - 404·400·non-granted: 로컬 Pro 해제 + Free 전환 (+ 토스트)
     - 네트워크 오류: 마지막으로 인증된 상태를 그대로 유지 (오프라인 PWA 보호) */
  let revalidation = null;
  function revalidateSavedLicense() {
    if (revalidation) return revalidation;
    const key = readLicenseKey();
    if (!key) return Promise.resolve({ state: 'none' });
    const wasPro = isPro();
    revalidation = validateLicenseKey(key).then(r => {
      if (r.state === 'granted') {
        if (!isPro()) setPlan('pro');
        else updateUI();
        return { state: 'granted', wasPro: wasPro };
      }
      if (r.state === 'invalid') {
        clearLicenseKey();
        if (wasPro) {
          setPlan('free');
          toast('라이선스 키가 만료되었거나 해지되어 Free 모드로 전환됐어요.', 'err', 4200);
        } else {
          updateUI();
        }
        return { state: 'invalid', wasPro: wasPro };
      }
      /* network / error: 캐시된 상태 유지 */
      return { state: r.state, wasPro: wasPro };
    }).catch(() => ({ state: 'error', wasPro: wasPro })).then(out => {
      revalidation = null;
      return out;
    });
    return revalidation;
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

  function licenseBoxHTML() {
    return '<details class="license-details" id="licenseDetails">' +
      '<summary class="license-summary">이미 구독하셨나요? 라이선스 키로 잠금 해제</summary>' +
      '<div class="license-body">' +
        '<div class="license-row">' +
          '<input id="licenseKeyInput" class="license-input" type="text" inputmode="text" autocomplete="off" autocapitalize="characters" spellcheck="false" placeholder="ENPRVC-XXXX-XXXX-XXXX" aria-label="라이선스 키" maxlength="80">' +
          '<button id="licenseSubmit" class="btn btn-primary license-btn" type="button">인증</button>' +
        '</div>' +
        '<p class="license-status" id="licenseStatus" role="status" aria-live="polite"></p>' +
        '<p class="license-hint">결제 완료 메일 또는 Polar 고객 포털에서 발급된 라이선스 키를 입력하세요.</p>' +
      '</div>' +
    '</details>';
  }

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
      licenseBoxHTML() +
      '</div>';
  }

  function setLicenseStatus(msg, state) {
    const st = $('licenseStatus');
    if (!st) return;
    st.textContent = msg || '';
    st.dataset.state = state || '';
  }

  let verifying = false;
  async function submitLicenseForm() {
    if (verifying) return;
    const input = $('licenseKeyInput');
    const btn = $('licenseSubmit');
    if (!input || !btn) return;
    const raw = normalizeKey(input.value);
    if (!raw) {
      setLicenseStatus('라이선스 키를 입력해 주세요.', 'error');
      try { input.focus(); } catch (e) {}
      return;
    }
    verifying = true;
    input.disabled = true;
    btn.disabled = true;
    const prev = btn.textContent;
    btn.textContent = '확인 중…';
    setLicenseStatus('Polar에서 라이선스 키를 확인하는 중…', 'pending');
    let r;
    try {
      r = await verifyLicenseKey(raw);
    } catch (e) {
      r = { ok: false, state: 'error' };
    } finally {
      verifying = false;
    }
    btn.textContent = prev;
    btn.disabled = false;
    input.disabled = false;
    if (r && r.ok) {
      setLicenseStatus('인증 완료! Pro 잠금이 해제됐어요.', 'ok');
      toast('라이선스가 인증되어 Pro가 활성화됐어요.', 'ok', 3200);
      closeModal();
      return;
    }
    const state = r ? r.state : 'error';
    if (state === 'invalid') {
      setLicenseStatus('유효하지 않거나 만료된 라이선스 키입니다.', 'error');
      try { input.focus(); input.select(); } catch (e) {}
    } else if (state === 'network') {
      setLicenseStatus('네트워크에 연결할 수 없어요. 인터넷 연결을 확인하고 다시 시도해 주세요.', 'error');
    } else {
      setLicenseStatus('지금은 라이선스 서버에 연결할 수 없어요. 잠시 후 다시 시도해 주세요.', 'error');
    }
  }

  function bindLicenseForm() {
    const input = $('licenseKeyInput');
    const btn = $('licenseSubmit');
    if (!input || !btn) return;
    btn.addEventListener('click', submitLicenseForm);
    input.addEventListener('keydown', e => {
      if (e.key === 'Enter') { e.preventDefault(); submitLicenseForm(); }
    });
    input.addEventListener('input', () => {
      const st = $('licenseStatus');
      if (st && st.dataset.state === 'error') { st.textContent = ''; st.dataset.state = ''; }
    });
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
    bindLicenseForm();
    body.scrollTop = 0;
    modal.hidden = false;
    document.body.style.overflow = 'hidden';
    if (o.license) {
      const det = $('licenseDetails');
      if (det) det.open = true;
      const inp = $('licenseKeyInput');
      if (det && det.scrollIntoView) { try { det.scrollIntoView({ block: 'nearest' }); } catch (e) {} }
      if (inp) { try { inp.focus({ preventScroll: true }); } catch (e) {} }
    } else {
      const closeBtn = $('modalClose');
      if (closeBtn && closeBtn.focus) { try { closeBtn.focus({ preventScroll: true }); } catch (e) {} }
    }
  }

  /* Pro 라이선스 관리 모달 — 마스킹된 키 + 라이선스 해제 */
  function openManageModal() {
    const modal = $('modal'), body = $('modalBody'), mt = $('modalTitle');
    if (!modal || !body) return;
    const masked = maskKey(readLicenseKey()) || readDisplayKey() || 'ENPRVC-••••-••••';
    if (mt) mt.textContent = 'ENP RVC Pro 라이선스';
    body.innerHTML = '<div class="pro-modal pro-manage">' +
      '<div class="pro-modal-kicker"><span class="plan-dot" aria-hidden="true"></span> ENP RVC Pro · 인증됨</div>' +
      '<h4 class="pro-modal-title">Pro 라이선스가 인증되어 있어요</h4>' +
      '<p class="pro-modal-desc">무제한 사용 · 고음질 WAV · 전체 프리셋 · 5단 믹싱이 모두 열려 있습니다.</p>' +
      '<div class="license-manage">' +
        '<span class="license-manage-label">등록된 라이선스 키</span>' +
        '<code class="license-masked" id="licenseMasked">' + esc(masked) + '</code>' +
      '</div>' +
      '<p class="license-hint">키는 이 브라우저에만 저장되고, 앱을 열 때마다 Polar에서 자동으로 다시 확인합니다. 다른 기기에서도 같은 키로 인증할 수 있어요.</p>' +
      '<button class="btn btn-ghost btn-block license-revoke" id="licenseRevoke" type="button">라이선스 해제</button>' +
      '<p class="pro-modal-note">해제하면 Free 플랜(하루 1회 · 저음질 MP3 저장)으로 돌아갑니다.</p>' +
      '</div>';
    body.scrollTop = 0;
    modal.hidden = false;
    document.body.style.overflow = 'hidden';
    const rev = $('licenseRevoke');
    if (rev) rev.addEventListener('click', () => {
      revokeLicense();
      closeModal();
      toast('라이선스를 해제했어요. Free 모드로 전환됐어요.', 'ok', 3200);
    });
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
      pill.dataset.verified = pro ? '1' : '0';
      const t = $('planPillText');
      if (t) t.textContent = pro ? 'PRO · 인증됨'
        : (maxed ? 'Free · 오늘 1/1회 사용 완료' : 'Free · 오늘 ' + used + '/1회 사용');
      pill.setAttribute('aria-label', pro ? 'Pro 인증됨 · 라이선스 관리 열기' : '현재 요금제와 오늘 사용량 · Pro 업그레이드 열기');
    }
    const up = $('planUpLink');
    if (up) up.textContent = pro ? '라이선스 관리 →' : 'Pro 업그레이드 →';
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
    const licenseBtn = t.closest('#btnLicenseKey');
    if (licenseBtn) {
      e.preventDefault(); e.stopPropagation();
      openUpgrade('plan', { license: true });
      return;
    }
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
    if (!e || e.key === PLAN_KEY || e.key === LICENSE_KEY || e.key === LICENSE_DISPLAY_KEY || e.key === USAGE_KEY || e.key === null) updateUI();
  });

  /* ---------------- boot ---------------- */
  function openPlanOrManage() {
    if (isPro()) openManageModal();
    else openUpgrade('plan');
  }
  function init() {
    const pill = $('planPill');
    if (pill) pill.addEventListener('click', openPlanOrManage);
    const up = $('planUpLink');
    if (up) up.addEventListener('click', openPlanOrManage);
    updateUI();
    /* 저장된 라이선스 키가 있으면 조용히 재검증 (오프라인이면 캐시 유지) */
    revalidateSavedLicense();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();

  ENP.pro = {
    POLAR_URL,
    POLAR_VALIDATE_URL,
    POLAR_ORG_ID,
    POLAR_BENEFIT_ID,
    PLAN_KEY,
    LICENSE_KEY,
    LICENSE_DISPLAY_KEY,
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
    openLicenseModal: () => openUpgrade('plan', { license: true }),
    openManageModal,
    updateUI,
    maskKey,
    validateLicenseKey,
    verifyLicenseKey,
    revokeLicense,
    revalidateSavedLicense,
    encodeMP3,
    exportLow,
    mp3Name
  };
})();
