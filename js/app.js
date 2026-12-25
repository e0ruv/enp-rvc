/* ENP RVC · app controller */
(function () {
  'use strict';
  const ENP = window.ENP;
  const util = ENP.util;
  const $ = id => document.getElementById(id);
  const on = (el, ev, fn) => el && el.addEventListener(ev, fn);
  /* Free / Pro 플랜 (js/pro.js) — Pro 잠금·하루 1회 무료 사용량 */
  const PRO = () => !!(window.ENP && ENP.pro && ENP.pro.isPro && ENP.pro.isPro());

  const LS_KEY = 'enp-rvc.v1';
  /* 보컬분리 탭은 최고급 모델 하나만 남겼다 — 저장값이 사라져도 이 기본값으로 돌아간다 */
  const DEFAULT_SEP_MODEL = 'mel_band_roformer_vocals_fv4_gabox.ckpt';
  const DEFAULT_SEP_DEREVERB = '';

  const DEFAULT_PARAMS = {
    clarity: { on: true, lowcut: 80, gate: -55, precise: false },
    tune: { on: true, key: 'auto', scale: 'major', speed: 45, amount: 100 },
    eq: { on: true, low: 0, mud: 0, presence: 0, air: 0 },
    comp: { on: true, amount: 45, makeup: 2, limiter: true },
    space: { on: true, mode: 'hall', mix: 26, decay: 1.4, predelay: 13 },
    vocalGain: 0, instGain: 0, offset: 0, targetPeak: -1, format: 'wav24'
  };

  const S = {
    base: '',
    connected: false,
    health: null,
    tab: 'separate',
    files: { sep: null, conv: null, vocal: null, inst: null },
    /* multi-file upload: each item = { id, file, name, size, state, note } */
    queues: { sep: [], conv: [] },
    qrun: { sep: null, conv: null },
    buffers: { sepVocal: null, sepInst: null, conv: null, vocal: null, inst: null },
    blobs: { sepVocal: null, sepInst: null, conv: null },
    peaks: { sepVocal: null, sepInst: null, conv: null, vocal: null, inst: null, out: null },
    models: [],
    params: JSON.parse(JSON.stringify(DEFAULT_PARAMS)),
    playing: false,
    raf: 0,
    resultBlob: null,
    busy: { sep: false, train: false, conv: false, master: false }
  };
  const engine = new ENP.MixEngine();

  /* ======================= persistence ======================= */
  function saveLS() {
    try {
      localStorage.setItem(LS_KEY, JSON.stringify({
        base: S.base, sepModel: $('sepModel').value, sepDereverb: $('sepDereverb').value,
        sepSampleRate: $('sepSampleRate').value, trainName: $('trainName').value,
        params: S.params
      }));
    } catch (e) {}
  }
  function loadLS() {
    try {
      const raw = localStorage.getItem(LS_KEY);
      if (!raw) return;
      const d = JSON.parse(raw);
      if (d.base) S.base = d.base;
      // 예전에 저장된 모델이 드롭다운에서 빠졌을 수 있으니, 실제 <option>이 있을 때만 복원
      setSelectIfExists('sepModel', d.sepModel, DEFAULT_SEP_MODEL);
      setSelectIfExists('sepDereverb', d.sepDereverb, DEFAULT_SEP_DEREVERB);
      if (d.sepSampleRate) $('sepSampleRate').value = d.sepSampleRate;
      if (d.trainName) $('trainName').value = d.trainName;
      if (d.params) mergeParams(d.params);
    } catch (e) {}
  }
  function hasOption(sel, val) {
    for (const o of sel.options) if (o.value === val) return true;
    return false;
  }
  // 저장값이 현재 목록에 없으면 조용히 기본값으로 되돌린다 (빈 드롭다운 방지)
  function setSelectIfExists(id, val, fallback) {
    const sel = $(id);
    if (!sel) return;
    if (val !== undefined && val !== null && hasOption(sel, val)) sel.value = val;
    else if (hasOption(sel, fallback)) sel.value = fallback;
  }
  function mergeParams(p) {
    const d = JSON.parse(JSON.stringify(DEFAULT_PARAMS));
    Object.keys(d).forEach(k => {
      if (p[k] && typeof p[k] === 'object') Object.assign(d[k], p[k]);
      else if (p[k] !== undefined) d[k] = p[k];
    });
    S.params = d;
  }

  /* ======================= tabs ======================= */
  function setTab(name) {
    S.tab = name;
    document.querySelectorAll('.tab').forEach(b => {
      b.setAttribute('aria-selected', String(b.dataset.tab === name));
    });
    document.querySelectorAll('.panel').forEach(p => {
      p.hidden = p.id !== 'panel-' + name;
    });
    if (name === 'mix') requestAnimationFrame(() => { drawEQ(); drawRev(); redrawAllWaves(); });
    if (name === 'train') refreshModels();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  /* ======================= connection ======================= */
  function setConn(state, label) {
    const pill = $('connBtn');
    pill.dataset.state = state;
    $('connLabel').textContent = label;
    S.connected = state === 'on';
    $('btnSeparate').disabled = !S.connected || !S.queues.sep.length || S.busy.sep;
    $('btnTrain').disabled = !S.connected || !(S.files.trainFiles || []).length || S.busy.train;
    updateConvReady();
    $('btnServerMaster').disabled = PRO() ? (!S.connected || !(engine.buffers.vocal || engine.buffers.inst)) : false;
    $('btnDetectKey').disabled = !S.connected || !engine.buffers.inst;
    $('sepHint').innerHTML = S.connected
      ? 'GPU 엔진 연결됨 · ' + util.esc((S.health && S.health.device) || 'device') + '. 첫 분리 시 모델 다운로드로 2~5분 더 걸릴 수 있습니다.'
      : '백엔드가 연결되면 이 탭의 GPU 분리가 활성화됩니다. 상단의 <b>백엔드 미연결</b> 배지를 눌러 연결하세요.';
    const tHint = $('trainHint');
    const cHint = $('convHint');
    if (tHint) tHint.innerHTML = S.connected
      ? '학습은 ' + util.esc((S.health && S.health.device) || 'GPU') + '에서 실행됩니다. 200 epoch 기준 20~40분, 탭을 닫으면 중단됩니다.'
      : '백엔드가 연결되면 Applio 학습이 활성화됩니다. 상단 배지에서 코랩 GPU를 연결하세요.';
    if (cHint) cHint.innerHTML = S.connected
      ? '변환은 ' + util.esc((S.health && S.health.device) || 'GPU') + '에서 실행됩니다. 보컬 1분당 약 5~15초.'
      : '백엔드가 연결되면 변환이 활성화됩니다. 모델은 학습 탭에서 만들거나 .pth 파일을 직접 올리세요.';
    if (S.health && S.health.device) {
      $('sepEngineChip').textContent = /cuda/i.test(S.health.device) ? 'GPU · ' + S.health.device.replace('cuda:', 'CUDA ') : S.health.device.toUpperCase();
    }
  }

  async function testConnection(silent) {
    const url = normBase($('backendUrl').value || S.base);
    if (!url) { if (!silent) util.toast('백엔드 URL을 입력하세요.', 'err'); return false; }
    $('connStatus').className = 'conn-status';
    $('connStatus').textContent = '연결 확인 중…';
    setConn('busy', '확인 중');
    try {
      const ctl = new AbortController();
      const to = setTimeout(() => ctl.abort(), 9000);
      const r = await fetch(url + '/health', { signal: ctl.signal });
      clearTimeout(to);
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const h = await r.json();
      S.health = h;
      S.base = url;
      $('backendUrl').value = url;
      const engines = h.engines || {};
      $('connStatus').className = 'conn-status ok';
      $('connStatus').textContent =
        '연결됨 · ' + (h.device || 'cpu') +
        ' · 분리 ' + (engines.separator ? '준비' : '없음') +
        ' · RVC ' + (engines.applio ? '준비' : '없음') +
        ' · 마스터링 ' + (engines.mastering ? '준비' : '없음');
      setConn('on', h.device && /cuda/i.test(h.device) ? 'GPU 연결됨' : '백엔드 연결됨');
      $('tuneNote').textContent = '오토튠·정밀 노이즈 제거는 서버 마스터링에서 적용됩니다 (키 ' +
        (S.params.tune.key === 'auto' ? '자동 감지' : S.params.tune.key + ' ' + S.params.tune.scale) + ').';
      if (!silent) util.toast('백엔드 연결됨', 'ok');
      refreshModels();
      saveLS();
      return true;
    } catch (e) {
      S.health = null;
      $('connStatus').className = 'conn-status err';
      $('connStatus').textContent = '연결 실패 · ' + (e.name === 'AbortError' ? '응답 없음 (URL 확인)' : e.message) +
        ' · 코랩이 실행 중인지 확인하세요.';
      setConn('error', '연결 실패');
      return false;
    }
  }

  function normBase(u) {
    let s = (u || '').trim();
    if (!s) return '';
    if (!/^https?:\/\//i.test(s)) s = 'https://' + s;
    return s.replace(/\/+$/, '');
  }

  /* ======================= API ======================= */
  async function postForm(path, fd, timeoutMs) {
    const ctl = new AbortController();
    const to = setTimeout(() => ctl.abort(), timeoutMs || 600000);
    try {
      const r = await fetch(S.base + path, { method: 'POST', body: fd, signal: ctl.signal });
      if (!r.ok) {
        let msg = 'HTTP ' + r.status;
        try { const j = await r.json(); if (j.detail) msg = typeof j.detail === 'string' ? j.detail : JSON.stringify(j.detail); } catch (e) {}
        throw new Error(msg);
      }
      return await r.json();
    } finally { clearTimeout(to); }
  }

  async function pollJob(jobId, kind) {
    const started = Date.now();
    for (;;) {
      let job;
      try {
        const r = await fetch(S.base + '/jobs/' + jobId);
        if (!r.ok) throw new Error('HTTP ' + r.status);
        job = await r.json();
      } catch (e) {
        await sleep(1500);
        if (Date.now() - started > 6 * 3600 * 1000) throw new Error('시간 초과');
        continue;
      }
      updateJobUI(kind, job, started);
      if (job.status === 'done') return job;
      if (job.status === 'error') throw new Error(job.error || '작업 실패');
      await sleep(1200);
    }
  }
  const sleep = ms => new Promise(r => setTimeout(r, ms));

  function updateJobUI(kind, job, started) {
    const map = {
      sep: { bar: 'sepBar', pct: 'sepPct', stage: 'sepStage', log: 'sepLog', eta: 'sepEta' },
      train: { bar: 'trainBar', pct: 'trainPct', stage: 'trainStage', log: 'trainLog', eta: 'trainEta' },
      conv: { bar: 'convBar', pct: 'convPct', stage: 'convStage', log: 'convLog', eta: 'convEta' }
    }[kind];
    if (!map) return;
    const pct = Math.max(0, Math.min(100, Math.round(job.progress || 0)));
    const qr = S.qrun[kind];
    const many = !!(qr && qr.n > 1);
    // 여러 곡 대기열에서는 막대를 전체 진행률로 보여 준다 (2/3곡 중 50% → 50%)
    const barPct = many ? Math.min(100, Math.round(((qr.i + pct / 100) / qr.n) * 100)) : pct;
    $(map.bar).style.width = barPct + '%';
    $(map.pct).textContent = barPct + '%';
    $(map.stage).textContent = (many ? (qr.i + 1) + '/' + qr.n + ' · ' : '') +
      (job.stage || (job.status === 'done' ? '완료' : '진행 중'));
    if (job.log) {
      const el = $(map.log);
      el.textContent = (many ? '[' + (qr.i + 1) + '/' + qr.n + '] ' + qr.name + '\n' : '') + job.log;
      el.scrollTop = el.scrollHeight;
    }
    const elapsed = (Date.now() - started) / 1000;
    if (pct > 3 && pct < 100) {
      const total = elapsed / (pct / 100);
      const left = Math.max(0, total - elapsed);
      $(map.eta).textContent = '약 ' + Math.ceil(left / 60) + '분 남음';
    } else if (pct >= 100) {
      $(map.eta).textContent = '완료';
    } else {
      $(map.eta).textContent = '—';
    }
  }

  function absUrl(p) {
    if (!p) return '';
    return /^https?:\/\//i.test(p) ? p : S.base + (p.startsWith('/') ? p : '/' + p);
  }

  /* ======================= decoding / waves ======================= */
  async function decodeFile(file) {
    await engine.ensureCtx();
    const ab = await file.arrayBuffer();
    return await engine.ctx.decodeAudioData(ab.slice(0));
  }

  function drawWaveEl(canvasId, key, opts) {
    const canvas = $(canvasId);
    ENP.Wave.draw(canvas, S.peaks[key], opts || {});
  }

  function redrawAllWaves() {
    drawWaveEl('waveSepVocal', 'sepVocal');
    drawWaveEl('waveSepInst', 'sepInst');
    drawWaveEl('waveConv', 'conv');
    drawWaveEl('waveMixVocal', 'vocal');
    drawWaveEl('waveMixInst', 'inst');
    drawWaveEl('waveMixOut', 'out');
  }

  /* ======================= SEPARATE tab ======================= */
  /* ================= multi-file queue (분리 · 변환 공통) ================= */
  let qseq = 0;
  const Q_STATE = { ready: '대기', run: '진행 중', done: '완료', error: '실패' };

  function mkQueueItem(f, opts) {
    return {
      id: 'q' + (++qseq), file: f, name: f.name, size: f.size,
      state: 'ready', note: '', result: null, srcLabel: (opts && opts.srcLabel) || ''
    };
  }
  function queueBytes(q) { return q.reduce((n, it) => n + (it.size || 0), 0); }

  function renderQueue(kind) {
    const q = S.queues[kind];
    const multi = q.length > 1;
    const listEl = $(kind + 'Queue');
    const headEl = $(kind + 'QueueHead');
    const cntEl = $(kind + 'QueueCount');
    if (headEl) headEl.hidden = !multi;
    if (cntEl) cntEl.textContent = q.length + '곡 · ' + util.fmtBytes(queueBytes(q));
    if (!listEl) return;
    listEl.hidden = !multi;
    listEl.innerHTML = '';
    if (!multi) return;
    q.forEach(it => {
      const li = document.createElement('li');
      li.dataset.state = it.state;
      li.dataset.qi = it.id;
      li.innerHTML = '<b class="q-name">' + util.esc(it.name) + '</b>' +
        '<span class="q-size">' + util.fmtBytes(it.size) + '</span>' +
        '<em class="q-state">' + (Q_STATE[it.state] || '') + '</em>' +
        '<button class="q-del" type="button" aria-label="목록에서 빼기"' +
        (it.state === 'run' ? ' disabled' : '') + '>✕</button>';
      listEl.appendChild(li);
    });
  }

  function bindQueueList(kind, onRemove) {
    const listEl = $(kind + 'Queue');
    if (listEl && !listEl.dataset.bound) {
      listEl.dataset.bound = '1';
      listEl.addEventListener('click', e => {
        const btn = e.target.closest && e.target.closest('.q-del');
        if (!btn || btn.disabled) return;
        const li = btn.closest('li');
        const it = S.queues[kind].find(x => x.id === (li && li.dataset.qi));
        if (it) onRemove(it);
      });
    }
    const clearBtn = $(kind + 'QueueClear');
    if (clearBtn && !clearBtn.dataset.bound) {
      clearBtn.dataset.bound = '1';
      clearBtn.addEventListener('click', () => onRemove(null));
    }
  }

  /* 결과 파일은 누를 때만 받아 둔다 (여러 곡을 한꺼번에 메모리에 올리지 않도록) */
  async function fetchAsFile(url, name) {
    const r = await fetch(url);
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const blob = await r.blob();
    return new File([blob], name || 'audio.wav', { type: blob.type || 'audio/wav' });
  }

  function addQueueError(listId, it, msg) {
    const list = $(listId);
    if (!list) return;
    list.hidden = false;
    const p = document.createElement('p');
    p.className = 'q-err';
    p.innerHTML = '<b>✕ ' + util.esc(it.name) + '</b><span>' + util.esc(msg) + '</span>';
    list.appendChild(p);
  }

  /* ======================= SEPARATE tab ======================= */
  const sepFileInput = $('sepFile');
  on(sepFileInput, 'change', e => {
    const files = Array.from(e.target.files || []);
    if (!files.length) return;
    addSepFiles(files);
    sepFileInput.value = '';
  });

  function addSepFiles(files) {
    if (!files || !files.length) return;
    const items = files.map(mkQueueItem);
    // 분리 중에 더 고르면 뒤에 붙이고, 아니면 새로 고른 묶음으로 바꿉니다.
    S.queues.sep = (S.busy.sep && S.queues.sep.length) ? S.queues.sep.concat(items) : items;
    syncSepQueue();
    util.toast(S.queues.sep.length === 1 ? '음원을 불러왔습니다' : S.queues.sep.length + '곡을 대기열에 담았습니다', 'ok');
  }

  function syncSepQueue() {
    const q = S.queues.sep;
    S.files.sep = q.length ? q[0].file : null;
    if (!q.length) {
      resetSepEmpty();
    } else if (q.length === 1) {
      useSepFile(q[0].file);
    } else {
      $('sepDropTitle').textContent = '다른 음원으로 교체';
      $('sepDrop').classList.add('compact');
      $('sepTrack').hidden = true;
      $('sepAudio').removeAttribute('src');
      $('sepResults').hidden = true;
      $('sepFileName').textContent = '—';
      $('sepFileMeta').textContent = '—';
    }
    renderQueue('sep');
    const lbl = $('btnSeparate').querySelector('span');
    if (lbl) lbl.textContent = q.length > 1 ? q.length + '곡 분리 실행' : '보컬 분리 실행';
    $('btnSeparate').disabled = !S.connected || S.busy.sep || !q.length;
  }

  function resetSepEmpty() {
    S.files.sep = null;
    $('sepFile').value = '';
    $('sepTrack').hidden = true;
    $('sepDrop').classList.remove('compact');
    $('sepDropTitle').textContent = '음원을 여기에 끌어다 놓기';
    $('sepAudio').removeAttribute('src');
    $('sepResults').hidden = true;
    $('btnSeparate').disabled = true;
  }

  function removeSepItem(it) {
    if (it && it.state === 'run') return util.toast('분리 중인 곡은 지울 수 없습니다.', 'err');
    if (!it && S.busy.sep) return util.toast('분리 중에는 전체를 지울 수 없습니다.', 'err');
    S.queues.sep = it ? S.queues.sep.filter(x => x !== it) : [];
    syncSepQueue();
  }
  bindQueueList('sep', removeSepItem);

  async function useSepFile(f) {
    S.files.sep = f;
    $('sepDropTitle').textContent = '다른 음원으로 교체';
    $('sepDrop').classList.add('compact');
    $('sepTrack').hidden = false;
    $('sepFileName').textContent = f.name;
    let dur = '';
    try {
      const buf = await decodeFile(f);
      dur = util.fmtTime(buf.duration) + ' · ';
      S.buffers.sepOriginal = buf;
    } catch (e) { dur = ''; }
    $('sepFileMeta').textContent = dur + util.fmtBytes(f.size);
    $('sepAudio').src = URL.createObjectURL(f);
    $('btnSeparate').disabled = !S.connected || S.busy.sep;
    $('sepResults').hidden = true;
    saveLS();
  }

  on($('sepClear'), 'click', () => removeSepItem(null));

  enableDrop($('sepDrop'), files => addSepFiles(files), 'sepDrop', true);

  on($('btnSeparate'), 'click', () => runSepQueue());

  async function runSepQueue() {
    const q = S.queues.sep;
    if (!q.length || !S.connected || S.busy.sep) return;
    if (!PRO()) {
      if (!ENP.pro.allowRun('보컬 분리')) return;
      ENP.pro.consumeRun();
    }
    if (q.length === 1) return runSepOne(q[0]);

    S.busy.sep = true;
    $('btnSeparate').disabled = true;
    $('sepResults').hidden = true;
    const resEl = $('sepQueueResults');
    resEl.hidden = false;
    resEl.innerHTML = '';
    q.forEach(it => { it.state = 'ready'; it.note = ''; });
    const n = q.length;
    let ok = 0, fail = 0;
    $('sepLog').textContent = n + '곡을 순서대로 분리합니다.';
    $('sepStage').textContent = '0/' + n;
    $('sepBar').style.width = '0%';
    $('sepPct').textContent = '0%';

    for (let i = 0; i < n; i++) {
      const it = q[i];
      it.state = 'run';
      renderQueue('sep');
      S.qrun.sep = { i, n, name: it.name };
      $('sepStage').textContent = (i + 1) + '/' + n + ' · 업로드 중…';
      $('sepBar').style.width = Math.round((i / n) * 100) + '%';
      $('sepPct').textContent = Math.round((i / n) * 100) + '%';
      try {
        const res = await separateOneFile(it);
        it.state = 'done';
        ok++;
        addSepResultCard(it, res);
      } catch (e) {
        it.state = 'error';
        it.note = e.message;
        fail++;
        $('sepLog').textContent = '[' + (i + 1) + '/' + n + '] ' + it.name + '\n[오류] ' + e.message;
        addQueueError('sepQueueResults', it, e.message);
      }
      renderQueue('sep');
    }

    S.qrun.sep = null;
    S.busy.sep = false;
    $('btnSeparate').disabled = !S.connected || !S.queues.sep.length;
    $('sepStage').textContent = '완료 ' + ok + '/' + n + (fail ? ' · 실패 ' + fail : '');
    $('sepBar').style.width = '100%';
    $('sepPct').textContent = '100%';
    $('sepEta').textContent = fail ? '오류 ' + fail + '곡' : '완료';
    util.toast('보컬 분리 완료 · ' + ok + '곡' + (fail ? ' (실패 ' + fail + '곡)' : ''), fail ? 'err' : 'ok', 4200);
  }

  async function separateOneFile(it) {
    const fd = new FormData();
    fd.append('audio', it.file, it.file.name);
    fd.append('model', $('sepModel').value);
    fd.append('dereverb', $('sepDereverb').value || '');
    fd.append('sample_rate', $('sepSampleRate').value);
    const job = await postForm('/separate', fd, 20 * 60000);
    const done = await pollJob(job.job_id, 'sep');
    return done.result || {};
  }

  async function runSepOne(it) {
    S.busy.sep = true;
    $('btnSeparate').disabled = true;
    $('sepStage').textContent = '업로드 중…';
    $('sepLog').textContent = '음원을 GPU 백엔드로 전송합니다.';
    $('sepBar').style.width = '2%';
    $('sepPct').textContent = '2%';
    $('sepResults').hidden = true;
    const qres = $('sepQueueResults');
    if (qres) { qres.hidden = true; qres.innerHTML = ''; }
    const t0 = Date.now();
    try {
      const res = await separateOneFile(it);
      await applySepResult(res, t0);
      util.toast('보컬 분리 완료', 'ok');
    } catch (e) {
      $('sepStage').textContent = '오류';
      $('sepLog').textContent += '\n[오류] ' + e.message;
      util.toast('분리 실패: ' + e.message, 'err', 4200);
      if (!PRO() && ENP.pro) ENP.pro.refundRun();
    } finally {
      S.busy.sep = false;
      $('btnSeparate').disabled = !S.connected || !S.queues.sep.length;
    }
  }

  async function applySepResult(res, t0) {
    const v = absUrl(res.vocals);
    const i = absUrl(res.instrumental);
    $('sepResults').hidden = false;
    $('dlSepVocal').href = v;
    $('dlSepVocal').download = res.vocals_name || 'vocals.wav';
    $('dlSepInst').href = i;
    $('dlSepInst').download = res.instrumental_name || 'instrumental.wav';
    $('sepStage').textContent = '완료';
    $('sepBar').style.width = '100%';
    $('sepPct').textContent = '100%';
    $('sepEta').textContent = '완료';
    $('sepLog').textContent += '\n보컬: ' + (res.vocals_name || 'vocals.wav') +
      '\nMR: ' + (res.instrumental_name || 'instrumental.wav') +
      (res.elapsed ? '\n처리 시간: ' + Math.round(res.elapsed) + '초' : '');

    const st = await fetchStem(v, 'sepVocal');
    const si = await fetchStem(i, 'sepInst');
    if (st) { S.buffers.sepVocal = st.buffer; S.peaks.sepVocal = ENP.Wave.peaks(st.buffer); drawWaveEl('waveSepVocal', 'sepVocal'); }
    if (si) { S.buffers.sepInst = si.buffer; S.peaks.sepInst = ENP.Wave.peaks(si.buffer); drawWaveEl('waveSepInst', 'sepInst', { muted: true }); }
    $('sepVocalChip').textContent = 'Vocals · ' + (st ? util.fmtTime(st.buffer.duration) : '');
    $('sepInstChip').textContent = 'Instrumental';
  }

  /* 여러 곡 분리 결과 — 곡마다 한 장씩 결과 목록에 쌓습니다 */
  function addSepResultCard(it, res) {
    const resEl = $('sepQueueResults');
    if (!resEl) return;
    const vocalUrl = absUrl(res.vocals);
    const instUrl = absUrl(res.instrumental);
    const base = it.name.replace(/\.[^.]+$/, '');
    const vocalName = res.vocals_name || (base + '_vocals.wav');
    const instName = res.instrumental_name || (base + '_instrumental.wav');
    it.result = { vocalUrl, instUrl, vocalName, instName };

    const card = document.createElement('article');
    card.className = 'q-result glass';
    card.dataset.qi = it.id;
    card.innerHTML =
      '<header><div class="q-result-title"><b>' + util.esc(it.name) + '</b>' +
        '<span>' + util.esc(vocalName) + ' · ' + util.esc(instName) +
        (res.elapsed ? ' · ' + Math.round(res.elapsed) + '초' : '') + '</span></div>' +
        '<span class="chip chip-accent">완료</span></header>' +
      '<audio class="mini-audio" controls preload="none" src="' + util.esc(vocalUrl) + '"></audio>' +
      '<div class="seg q-src"><button type="button" data-src="vocal" class="on">보컬</button>' +
        '<button type="button" data-src="inst">MR</button></div>' +
      '<div class="stem-actions">' +
        '<button class="btn btn-ghost small free-only" type="button" data-low-url="' + util.esc(vocalUrl) + '" data-low-name="' + util.esc(vocalName) + '">저음질 MP3 저장</button>' +
        '<a class="btn btn-ghost small pro-export" href="' + util.esc(vocalUrl) + '" download="' + util.esc(vocalName) + '" data-pro-export="wav" data-pro-label="보컬 스템">보컬 WAV 저장 <span class="lock-badge">🔒 Pro</span></a>' +
        '<button class="btn btn-ghost small free-only" type="button" data-low-url="' + util.esc(instUrl) + '" data-low-name="' + util.esc(instName) + '">저음질 MP3 저장</button>' +
        '<a class="btn btn-ghost small pro-export" href="' + util.esc(instUrl) + '" download="' + util.esc(instName) + '" data-pro-export="wav" data-pro-label="MR 스템">MR WAV 저장 <span class="lock-badge">🔒 Pro</span></a>' +
      '</div>' +
      '<div class="stem-send">' +
        '<button class="btn btn-small" type="button" data-act="to-conv">변환으로 보내기</button>' +
        '<button class="btn btn-small" type="button" data-act="vocal-mix">보컬 → 믹싱</button>' +
        '<button class="btn btn-small" type="button" data-act="inst-mix">MR → 믹싱</button>' +
      '</div>';

    const audio = card.querySelector('audio');
    card.querySelectorAll('.q-src button').forEach(b => on(b, 'click', () => {
      card.querySelectorAll('.q-src button').forEach(x => x.classList.toggle('on', x === b));
      audio.src = b.dataset.src === 'inst' ? instUrl : vocalUrl;
      audio.play().catch(() => {});
    }));

    card.querySelectorAll('[data-act]').forEach(b => on(b, 'click', async () => {
      const act = b.dataset.act;
      b.disabled = true;
      try {
        if (act === 'to-conv') {
          const f = await fetchAsFile(vocalUrl, vocalName);
          addConvFiles([f], { append: true, srcLabel: '분리된 보컬' });
          setTab('convert');
          util.toast('보컬을 변환 대기열에 넣었습니다', 'ok');
        } else {
          const isVocal = act === 'vocal-mix';
          const f = await fetchAsFile(isVocal ? vocalUrl : instUrl, isVocal ? vocalName : instName);
          await loadMixFile(f, isVocal ? 'vocal' : 'inst');
          setTab('mix');
          util.toast((isVocal ? '보컬' : 'MR') + '을 믹싱 탭으로 보냈습니다', 'ok');
        }
      } catch (e) {
        util.toast('전달 실패: ' + e.message, 'err');
      } finally {
        b.disabled = false;
      }
    }));

    resEl.appendChild(card);
  }

  async function fetchStem(url, key) {
    try {
      const r = await fetch(url);
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const blob = await r.blob();
      const ab = await blob.arrayBuffer();
      await engine.ensureCtx();
      const buffer = await engine.ctx.decodeAudioData(ab);
      S.blobs[key] = blob;
      return { blob, buffer };
    } catch (e) {
      util.toast('결과 파일을 불러오지 못했습니다: ' + e.message, 'err');
      return null;
    }
  }

  async function fetchToFile(url, name, key) {
    if (S.blobs[key]) return new File([S.blobs[key]], name || key + '.wav', { type: 'audio/wav' });
    const r = await fetch(url);
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const blob = await r.blob();
    return new File([blob], name || key + '.wav', { type: blob.type || 'audio/wav' });
  }

  /* stem play toggle */
  document.querySelectorAll('[data-stem-play]').forEach(btn => {
    on(btn, 'click', () => {
      const key = btn.dataset.stemPlay;
      const map = { sepVocal: 'waveSepVocal', sepInst: 'waveSepInst' };
      const buf = key === 'sepVocal' ? S.buffers.sepVocal : S.buffers.sepInst;
      if (!buf) return;
      togglePreview(buf, btn, map[key], key);
    });
  });

  let previewSrc = null, previewBtn = null;
  async function togglePreview(buffer, btn, canvasId, key) {
    await engine.ensureCtx();
    if (previewSrc) {
      try { previewSrc.stop(); } catch (e) {}
      previewSrc = null;
      if (previewBtn) previewBtn.textContent = '▶ 듣기';
      drawWaveEl(canvasId, key, { muted: key !== 'sepVocal' });
      previewBtn = null;
      return;
    }
    const src = engine.ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(engine.ctx.destination);
    src.start();
    previewSrc = src;
    previewBtn = btn;
    btn.textContent = '■ 정지';
    const t0 = engine.ctx.currentTime;
    const dur = buffer.duration;
    const peaks = S.peaks[key];
    const tick = () => {
      if (previewSrc !== src) return;
      const p = (engine.ctx.currentTime - t0) / dur;
      ENP.Wave.draw($(canvasId), peaks, { progress: Math.min(1, p), muted: key !== 'sepVocal' });
      if (p < 1) requestAnimationFrame(tick);
      else { previewSrc = null; btn.textContent = '▶ 듣기'; drawWaveEl(canvasId, key, { muted: key !== 'sepVocal' }); }
    };
    tick();
    src.onended = () => { if (previewSrc === src) { previewSrc = null; btn.textContent = '▶ 듣기'; drawWaveEl(canvasId, key, { muted: key !== 'sepVocal' }); } };
  }

  /* send buttons */
  document.querySelectorAll('[data-send]').forEach(btn => {
    on(btn, 'click', async () => {
      const [from, to] = btn.dataset.send.split(':');
      try {
        if (from === 'vocal' && to === 'convert') {
          if (!S.buffers.sepVocal) return util.toast('먼저 분리를 실행하세요.', 'err');
          const f = await fetchToFile($('dlSepVocal').href, ($('dlSepVocal').download || 'vocals.wav'), 'sepVocal');
          await addConvFiles([f], { append: true, srcLabel: '분리된 보컬' });
          setTab('convert');
          util.toast('분리한 보컬을 변환 탭으로 보냈습니다', 'ok');
        } else if (from === 'vocal' && to === 'mix') {
          if (!S.buffers.sepVocal) return util.toast('먼저 분리를 실행하세요.', 'err');
          engine.setBuffer('vocal', S.buffers.sepVocal, $('dlSepVocal').download || 'vocals.wav');
          S.files.vocal = await fetchToFile($('dlSepVocal').href, ($('dlSepVocal').download || 'vocals.wav'), 'sepVocal');
          S.peaks.vocal = S.peaks.sepVocal || ENP.Wave.peaks(S.buffers.sepVocal);
          $('mixVocalName').textContent = S.files.vocal.name;
          drawWaveEl('waveMixVocal', 'vocal');
          updateMixReady();
          setTab('mix');
          util.toast('보컬을 믹싱 탭으로 보냈습니다', 'ok');
        } else if (from === 'inst' && to === 'mix') {
          if (!S.buffers.sepInst) return util.toast('먼저 분리를 실행하세요.', 'err');
          engine.setBuffer('inst', S.buffers.sepInst, $('dlSepInst').download || 'instrumental.wav');
          S.files.inst = await fetchToFile($('dlSepInst').href, ($('dlSepInst').download || 'instrumental.wav'), 'sepInst');
          S.peaks.inst = S.peaks.sepInst || ENP.Wave.peaks(S.buffers.sepInst);
          $('mixInstName').textContent = S.files.inst.name;
          drawWaveEl('waveMixInst', 'inst', { muted: true });
          updateMixReady();
          setTab('mix');
          util.toast('MR을 믹싱 탭으로 보냈습니다', 'ok');
        } else if (from === 'conv' && to === 'mix') {
          if (!S.buffers.conv) return util.toast('변환 결과가 없습니다.', 'err');
          engine.setBuffer('vocal', S.buffers.conv, $('dlConv').download || 'ai-vocal.wav');
          S.files.vocal = await fetchToFile($('dlConv').href, ($('dlConv').download || 'ai-vocal.wav'), 'conv');
          S.peaks.vocal = S.peaks.conv || ENP.Wave.peaks(S.buffers.conv);
          $('mixVocalName').textContent = S.files.vocal.name;
          drawWaveEl('waveMixVocal', 'vocal');
          updateMixReady();
          setTab('mix');
          util.toast('AI 보컬을 믹싱 탭으로 보냈습니다', 'ok');
        }
      } catch (e) {
        util.toast('전달 실패: ' + e.message, 'err');
      }
    });
  });

  /* ======================= TRAIN tab ======================= */
  const trainInput = $('trainFiles');
  on(trainInput, 'change', e => {
    const files = Array.from(e.target.files || []);
    if (!files.length) return;
    addTrainFiles(files);
    trainInput.value = '';
  });
  enableDrop($('trainDrop'), files => addTrainFiles(files), 'trainDrop', true);

  /* 여러 번 나누어 골라도 기존 목록에 이어 붙입니다 (같은 파일은 한 번만) */
  function addTrainFiles(files) {
    if (!files || !files.length) return;
    const key = f => f.name + '|' + f.size + '|' + (f.lastModified || 0);
    const have = new Set((S.files.trainFiles || []).map(key));
    const add = files.filter(f => !have.has(key(f)));
    if (!add.length) return util.toast('이미 목록에 있는 파일입니다.', 'err');
    S.files.trainFiles = (S.files.trainFiles || []).concat(add);
    renderTrainFiles(S.files.trainFiles);
    $('btnTrain').disabled = !S.connected || S.busy.train;
    if (!$('trainName').value) {
      const guess = add[0].name.replace(/\.[^.]+$/, '').replace(/[^a-zA-Z0-9_-]/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, '').slice(0, 32);
      $('trainName').value = (guess && /[a-zA-Z0-9]/.test(guess)) ? guess : 'myvoice';
    }
    util.toast(add.length + '개 파일을 추가했습니다 · 총 ' + S.files.trainFiles.length + '개', 'ok');
  }

  function renderTrainFiles(files) {
    const list = $('trainFileList');
    list.innerHTML = '';
    let bytes = files.reduce((n, f) => n + f.size, 0);
    files.slice(0, 40).forEach(f => {
      const li = document.createElement('li');
      li.innerHTML = '<b>' + util.esc(f.name) + '</b>' +
        '<span class="q-size">' + util.fmtBytes(f.size) + '</span>' +
        '<button class="q-del" type="button" aria-label="목록에서 빼기">✕</button>';
      on(li.querySelector('.q-del'), 'click', e => {
        e.preventDefault(); e.stopPropagation();
        S.files.trainFiles = (S.files.trainFiles || []).filter(x => x !== f);
        renderTrainFiles(S.files.trainFiles);
        $('btnTrain').disabled = !S.connected || !S.files.trainFiles.length || S.busy.train;
      });
      list.appendChild(li);
    });
    if (files.length > 40) {
      const li = document.createElement('li');
      li.textContent = '…외 ' + (files.length - 40) + '개';
      list.appendChild(li);
    }
    $('trainDsCount').textContent = files.length + '개 · ' + util.fmtBytes(bytes);
  }

  on($('trainEpochs'), 'input', e => {
    $('epochVal').textContent = e.target.value;
    util.setRangeFill(e.target);
  });

  const srButtons = document.querySelectorAll('#trainSr button');
  srButtons.forEach(b => on(b, 'click', () => {
    srButtons.forEach(x => x.classList.remove('on'));
    b.classList.add('on');
    // RefineGAN only supports 24k/32k
    const voc = document.querySelector('#trainVocoder button.on');
    if (voc && voc.dataset.val === 'RefineGAN' && b.dataset.val === '48000') {
      document.querySelectorAll('#trainVocoder button').forEach(x => x.classList.toggle('on', x.dataset.val === 'RefineGAN'));
      util.toast('RefineGAN은 32 kHz까지 지원해 32k로 맞췄습니다. 48k는 HiFi-GAN을 쓰세요.', 'err', 4200);
      document.querySelectorAll('#trainSr button').forEach(x => x.classList.toggle('on', x.dataset.val === '32000'));
    }
    if (voc && voc.dataset.val === 'RefineGAN' && b.dataset.val === '40000') {
      document.querySelectorAll('#trainSr button').forEach(x => x.classList.toggle('on', x.dataset.val === '32000'));
      util.toast('RefineGAN은 32 kHz까지 지원합니다.', 'err');
    }
  }));
  document.querySelectorAll('#trainVocoder button').forEach(b => on(b, 'click', () => {
    if (b.dataset.val === 'RefineGAN') {
      const sr = document.querySelector('#trainSr button.on').dataset.val;
      if (sr === '48000' || sr === '40000') {
        document.querySelectorAll('#trainSr button').forEach(x => x.classList.toggle('on', x.dataset.val === '32000'));
        util.toast('RefineGAN은 24/32 kHz 전용이라 32k로 바꿨습니다', 'err', 3800);
      }
    }
    document.querySelectorAll('#trainVocoder button').forEach(x => x.classList.remove('on'));
    b.classList.add('on');
  }));
  document.querySelectorAll('#trainF0 button').forEach(b => on(b, 'click', () => {
    document.querySelectorAll('#trainF0 button').forEach(x => x.classList.remove('on'));
    b.classList.add('on');
  }));

  on($('btnTrain'), 'click', async () => {
    const files = S.files.trainFiles;
    const name = ($('trainName').value || '').trim();
    if (!files || !files.length) return util.toast('데이터셋 파일을 넣어 주세요.', 'err');
    if (!/^[a-zA-Z0-9_-]{1,40}$/.test(name)) return util.toast('모델 이름은 영문·숫자·_·-만 40자 이내로.', 'err');
    if (!S.connected) return util.toast('백엔드를 먼저 연결하세요.', 'err');
    if (!PRO()) {
      if (!ENP.pro.allowRun('모델 학습')) return;
      ENP.pro.consumeRun();
    }
    S.busy.train = true;
    $('btnTrain').disabled = true;
    $('trainStage').textContent = '업로드 중…';
    $('trainLog').textContent = '데이터셋을 업로드합니다 (' + files.length + '개 파일)';
    const t0 = Date.now();
    try {
      const fd = new FormData();
      files.forEach(f => fd.append('files', f, f.name));
      fd.append('model_name', name);
      fd.append('sample_rate', document.querySelector('#trainSr button.on').dataset.val);
      fd.append('epochs', $('trainEpochs').value);
      fd.append('vocoder', document.querySelector('#trainVocoder button.on').dataset.val);
      fd.append('f0_method', document.querySelector('#trainF0 button.on').dataset.val);
      fd.append('batch_size', $('trainBatch').value);
      const job = await postForm('/train', fd, 30 * 60000);
      const done = await pollJob(job.job_id, 'train');
      $('trainStage').textContent = '완료';
      $('trainLog').textContent += '\n모델 저장 완료: ' + (done.result && done.result.model ? done.result.model.name : name);
      util.toast('학습 완료 · 모델이 저장됐습니다', 'ok', 4000);
      await refreshModels();
      if (done.result && done.result.model) selectConvertModel(done.result.model.id);
    } catch (e) {
      $('trainStage').textContent = '오류';
      $('trainLog').textContent += '\n[오류] ' + e.message;
      util.toast('학습 실패: ' + e.message, 'err', 4500);
      if (!PRO() && ENP.pro) ENP.pro.refundRun();
    } finally {
      S.busy.train = false;
      $('btnTrain').disabled = !S.connected || !(S.files.trainFiles || []).length;
    }
  });

  on($('btnRefreshModels'), 'click', refreshModels);

  async function refreshModels() {
    if (!S.connected) return;
    try {
      const r = await fetch(S.base + '/models');
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const j = await r.json();
      S.models = j.models || [];
      renderModels();
      fillConvModels();
    } catch (e) {}
  }

  function renderModels() {
    const ul = $('modelList');
    ul.innerHTML = '';
    if (!S.models.length) {
      ul.innerHTML = '<li class="empty">아직 학습한 모델이 없습니다.</li>';
      return;
    }
    S.models.forEach(m => {
      const li = document.createElement('li');
      li.innerHTML =
        '<div><b>' + util.esc(m.name) + '</b><br><span style="font-size:10.5px;color:var(--muted-2)">' +
        util.esc([m.sample_rate ? m.sample_rate / 1000 + 'k' : '', m.vocoder || '', m.created ? new Date((m.created < 1e12 ? m.created * 1000 : m.created)).toLocaleDateString('ko-KR') : ''].filter(Boolean).join(' · ')) +
        '</span></div><div class="m-actions">' +
        (m.pth ? '<a href="' + absUrl(m.pth) + '" download>pth</a>' : '') +
        (m.index ? '<a href="' + absUrl(m.index) + '" download>index</a>' : '') +
        '<button data-use-model="' + util.esc(m.id) + '">변환에 사용</button></div>';
      ul.appendChild(li);
    });
    ul.querySelectorAll('[data-use-model]').forEach(b => on(b, 'click', () => {
      selectConvertModel(b.dataset.useModel);
      setTab('convert');
      util.toast('모델을 선택했습니다', 'ok');
    }));
  }

  function fillConvModels() {
    const sel = $('convModel');
    const cur = sel.value;
    sel.innerHTML = '<option value="">서버 모델 없음 (직접 업로드)</option>';
    S.models.forEach(m => {
      const o = document.createElement('option');
      o.value = m.id;
      o.textContent = m.name + (m.sample_rate ? ' · ' + m.sample_rate / 1000 + 'k' : '');
      sel.appendChild(o);
    });
    if (cur) sel.value = cur;
    syncConvModelChip();
  }
  function selectConvertModel(id) {
    fillConvModels();
    $('convModel').value = id || '';
    syncConvModelChip();
    updateConvReady();
  }
  function syncConvModelChip() {
    const v = $('convModel').value;
    const m = S.models.find(x => x.id === v);
    $('convModelChip').textContent = m ? m.name : ($('convPth').files[0] ? '업로드 모델' : '선택 필요');
  }

  /* ======================= CONVERT tab ======================= */
  on($('convFile'), 'change', e => {
    const files = Array.from(e.target.files || []);
    if (!files.length) return;
    addConvFiles(files);
    $('convFile').value = '';
  });
  enableDrop($('convDrop'), files => addConvFiles(files), 'convDrop', true);

  async function addConvFiles(files, opts) {
    if (!files || !files.length) return;
    const append = (opts && opts.append) || (S.busy.conv && S.queues.conv.length);
    const items = files.map(f => mkQueueItem(f, opts));
    S.queues.conv = append ? S.queues.conv.concat(items) : items;
    await syncConvQueue();
    util.toast(S.queues.conv.length === 1 ? '보컬 파일을 불러왔습니다' : S.queues.conv.length + '곡을 변환 대기열에 담았습니다', 'ok');
  }

  async function syncConvQueue() {
    const q = S.queues.conv;
    S.files.conv = q.length ? q[0].file : null;
    if (!q.length) {
      S.buffers.conv = null;
      $('convFile').value = '';
      $('convTrack').hidden = true;
      $('convAudio').hidden = true;
      $('convAudio').removeAttribute('src');
      $('convFileName').textContent = '—';
      $('convFileMeta').textContent = '—';
      $('convSrcChip').textContent = '—';
      $('convResultCard').hidden = true;
    } else if (q.length === 1) {
      await useConvFile(q[0].file, q[0].srcLabel);
    } else {
      S.buffers.conv = null;
      $('convTrack').hidden = true;
      $('convAudio').hidden = true;
      $('convAudio').removeAttribute('src');
      $('convFileName').textContent = '—';
      $('convFileMeta').textContent = '—';
      $('convSrcChip').textContent = q.length + '곡';
      $('convResultCard').hidden = true;
    }
    renderQueue('conv');
    const convLbl = $('btnConvert').querySelector('[data-label]');
    if (convLbl) convLbl.textContent = q.length > 1 ? q.length + '곡 변환 실행' : 'AI 커버 변환 실행';
    else $('btnConvert').textContent = q.length > 1 ? q.length + '곡 변환 실행' : 'AI 커버 변환 실행';
    updateConvReady();
  }

  async function useConvFile(f, label) {
    S.files.conv = f;
    S.buffers.conv = null;
    try {
      const b = await decodeFile(f);
      S.buffers.conv = b;
      S.peaks.conv = ENP.Wave.peaks(b);
    } catch (err) {}
    $('convTrack').hidden = false;
    $('convFileName').textContent = f.name;
    $('convFileMeta').textContent = (S.buffers.conv ? util.fmtTime(S.buffers.conv.duration) + ' · ' : '') + util.fmtBytes(f.size);
    $('convSrcChip').textContent = label || '직접 업로드';
    $('convAudio').hidden = false;
    $('convAudio').src = URL.createObjectURL(f);
    updateConvReady();
  }

  function removeConvItem(it) {
    if (it && it.state === 'run') return util.toast('변환 중인 곡은 지울 수 없습니다.', 'err');
    if (!it && S.busy.conv) return util.toast('변환 중에는 전체를 지울 수 없습니다.', 'err');
    S.queues.conv = it ? S.queues.conv.filter(x => x !== it) : [];
    syncConvQueue();
  }
  bindQueueList('conv', removeConvItem);


  on($('convPth'), 'change', () => {
    const f = $('convPth').files[0];
    $('pthName').textContent = f ? f.name : '.pth 파일 선택';
    $('pthName').classList.toggle('has', !!f);
    syncConvModelChip(); updateConvReady();
  });
  on($('convIndex'), 'change', () => {
    const f = $('convIndex').files[0];
    $('idxName').textContent = f ? f.name : '.index 파일 선택';
    $('idxName').classList.toggle('has', !!f);
  });
  on($('pthClear'), 'click', e => {
    e.preventDefault(); e.stopPropagation();
    $('convPth').value = ''; $('pthName').textContent = '.pth 파일 선택';
    $('pthName').classList.remove('has'); syncConvModelChip(); updateConvReady();
  });
  on($('idxClear'), 'click', e => {
    e.preventDefault(); e.stopPropagation();
    $('convIndex').value = ''; $('idxName').textContent = '.index 파일 선택';
    $('idxName').classList.remove('has');
  });
  on($('convModel'), 'change', () => { syncConvModelChip(); updateConvReady(); });

  function updateConvReady() {
    const hasSrc = !!(S.queues.conv.length || S.files.conv || S.buffers.conv);
    const hasModel = !!($('convModel').value || $('convPth').files[0]);
    $('btnConvert').disabled = !(S.connected && hasSrc && hasModel && !S.busy.conv);
  }

  on($('convPitch'), 'input', e => {
    $('pitchVal').textContent = (e.target.value > 0 ? '+' : '') + e.target.value;
    util.setRangeFill(e.target);
  });
  on($('pitchDown'), 'click', () => {
    const el = $('convPitch');
    el.value = Math.max(-12, +el.value - 1);
    el.dispatchEvent(new Event('input'));
  });
  on($('pitchUp'), 'click', () => {
    const el = $('convPitch');
    el.value = Math.min(12, +el.value + 1);
    el.dispatchEvent(new Event('input'));
  });
  on($('convIndexRate'), 'input', e => {
    $('idxVal').textContent = (+e.target.value).toFixed(2);
    util.setRangeFill(e.target);
  });
  on($('convProtect'), 'input', e => {
    $('protVal').textContent = (+e.target.value).toFixed(2);
    util.setRangeFill(e.target);
  });
  document.querySelectorAll('#convF0 button').forEach(b => on(b, 'click', () => {
    document.querySelectorAll('#convF0 button').forEach(x => x.classList.remove('on'));
    b.classList.add('on');
  }));
  document.querySelectorAll('#convClean button').forEach(b => on(b, 'click', () => {
    document.querySelectorAll('#convClean button').forEach(x => x.classList.remove('on'));
    b.classList.add('on');
  }));

  on($('btnConvert'), 'click', () => runConvQueue());

  async function runConvQueue() {
    if (!S.connected) return util.toast('백엔드를 먼저 연결하세요.', 'err');
    const q = S.queues.conv;
    if (!q.length) return util.toast('보컬 파일을 넣어 주세요.', 'err');
    if (!PRO()) {
      if (!ENP.pro.allowRun('AI 커버 변환')) return;
      ENP.pro.consumeRun();
    }
    if (q.length === 1) return runConvOne(q[0]);

    $('convResults').hidden = false;
    const resEl = $('convResults');
    resEl.innerHTML = '';
    S.busy.conv = true;
    $('btnConvert').disabled = true;
    $('convResultCard').hidden = true;
    q.forEach(it => { it.state = 'ready'; it.note = ''; });
    const n = q.length;
    let ok = 0, fail = 0;
    $('convLog').textContent = n + '곡을 순서대로 변환합니다.';
    $('convStage').textContent = '0/' + n;
    $('convBar').style.width = '0%';
    $('convPct').textContent = '0%';

    for (let i = 0; i < n; i++) {
      const it = q[i];
      it.state = 'run';
      renderQueue('conv');
      S.qrun.conv = { i, n, name: it.name };
      $('convStage').textContent = (i + 1) + '/' + n + ' · 업로드 중…';
      $('convBar').style.width = Math.round((i / n) * 100) + '%';
      $('convPct').textContent = Math.round((i / n) * 100) + '%';
      try {
        const res = await convertOneFile(it);
        it.state = 'done';
        ok++;
        addConvResultCard(it, res);
      } catch (e) {
        it.state = 'error';
        it.note = e.message;
        fail++;
        $('convLog').textContent = '[' + (i + 1) + '/' + n + '] ' + it.name + '\n[오류] ' + e.message;
        addQueueError('convResults', it, e.message);
      }
      renderQueue('conv');
    }

    S.qrun.conv = null;
    S.busy.conv = false;
    updateConvReady();
    $('convStage').textContent = '완료 ' + ok + '/' + n + (fail ? ' · 실패 ' + fail : '');
    $('convBar').style.width = '100%';
    $('convPct').textContent = '100%';
    $('convEta').textContent = fail ? '오류 ' + fail + '곡' : '완료';
    util.toast('AI 커버 변환 완료 · ' + ok + '곡' + (fail ? ' (실패 ' + fail + '곡)' : ''), fail ? 'err' : 'ok', 4200);
  }

  async function convertOneFile(it) {
    const fd = new FormData();
    fd.append('audio', it.file, it.file.name || 'vocal.wav');
    const modelId = $('convModel').value;
    if (modelId) fd.append('model_id', modelId);
    const pth = $('convPth').files[0];
    if (pth) fd.append('pth', pth, pth.name);
    const idx = $('convIndex').files[0];
    if (idx) fd.append('index', idx, idx.name);
    fd.append('pitch', $('convPitch').value);
    fd.append('f0_method', document.querySelector('#convF0 button.on').dataset.val);
    fd.append('index_rate', $('convIndexRate').value);
    fd.append('protect', $('convProtect').value);
    fd.append('cleanup', document.querySelector('#convClean button.on').dataset.val);
    const job = await postForm('/convert', fd, 30 * 60000);
    const done = await pollJob(job.job_id, 'conv');
    return done.result || {};
  }

  /* 여러 곡 변환 결과 — 곡마다 한 장씩 결과 목록에 쌓습니다 */
  function addConvResultCard(it, res) {
    const resEl = $('convResults');
    if (!resEl) return;
    const url = absUrl(res.output);
    const base = it.name.replace(/\.[^.]+$/, '');
    const name = res.output_name || (base + '_ai.wav');
    it.result = { url, name };
    const card = document.createElement('article');
    card.className = 'q-result glass';
    card.dataset.qi = it.id;
    card.innerHTML =
      '<header><div class="q-result-title"><b>' + util.esc(it.name) + '</b>' +
        '<span>' + util.esc(name) + (res.elapsed ? ' · ' + Math.round(res.elapsed) + '초' : '') + '</span></div>' +
        '<span class="chip chip-accent">AI Vocal</span></header>' +
      '<audio class="mini-audio" controls preload="none" src="' + util.esc(url) + '"></audio>' +
      '<div class="stem-actions">' +
        '<button class="btn btn-ghost small free-only" type="button" data-low-url="' + util.esc(url) + '" data-low-name="' + util.esc(name) + '">저음질 MP3 저장</button>' +
        '<a class="btn btn-ghost small pro-export" href="' + util.esc(url) + '" download="' + util.esc(name) + '" data-pro-export="wav" data-pro-label="AI 보컬">WAV 저장 <span class="lock-badge">🔒 Pro</span></a>' +
        '<button class="btn btn-small" type="button" data-act="mix">믹싱으로 보내기</button>' +
      '</div>';
    on(card.querySelector('[data-act="mix"]'), 'click', async e => {
      const b = e.currentTarget;
      b.disabled = true;
      try {
        const f = await fetchAsFile(url, name);
        await loadMixFile(f, 'vocal');
        setTab('mix');
        util.toast('AI 보컬을 믹싱 탭으로 보냈습니다', 'ok');
      } catch (err) {
        util.toast('전달 실패: ' + err.message, 'err');
      } finally {
        b.disabled = false;
      }
    });
    resEl.appendChild(card);
  }

  async function runConvOne(it) {
    const src = it.file || S.files.conv;
    if (!src) return util.toast('보컬 파일을 넣어 주세요.', 'err');
    S.busy.conv = true;
    $('btnConvert').disabled = true;
    $('convStage').textContent = '업로드 중…';
    $('convLog').textContent = '변환 요청을 보냅니다.';
    $('convResultCard').hidden = true;
    const qres = $('convResults');
    if (qres) { qres.hidden = true; qres.innerHTML = ''; }
    try {
      const res = await convertOneFile({ file: src, name: src.name });
      const url = absUrl(res.output);
      const name = res.output_name || 'ai-vocal.wav';
      $('convResultCard').hidden = false;
      $('dlConv').href = url;
      $('dlConv').download = name;
      $('convResultAudio').src = url;
      $('convStage').textContent = '완료';
      $('convBar').style.width = '100%';
      $('convPct').textContent = '100%';
      $('convLog').textContent += '\n변환 완료: ' + name;
      const st = await fetchStem(url, 'conv');
      if (st) {
        S.buffers.conv = st.buffer;
        S.peaks.conv = ENP.Wave.peaks(st.buffer);
        drawWaveEl('waveConv', 'conv');
      }
      util.toast('AI 커버 변환 완료', 'ok');
    } catch (e) {
      $('convStage').textContent = '오류';
      $('convLog').textContent += '\n[오류] ' + e.message;
      util.toast('변환 실패: ' + e.message, 'err', 4500);
      if (!PRO() && ENP.pro) ENP.pro.refundRun();
    } finally {
      S.busy.conv = false;
      updateConvReady();
    }
  }

  /* ======================= MIX tab ======================= */
  on($('mixVocalFile'), 'change', e => loadMixFile(e.target.files[0], 'vocal'));
  on($('mixInstFile'), 'change', e => loadMixFile(e.target.files[0], 'inst'));
  enableDrop($('mixVocalName').closest('.drop'), f => loadMixFile(f, 'vocal'), null);
  enableDrop($('mixInstName').closest('.drop'), f => loadMixFile(f, 'inst'), null);

  async function loadMixFile(file, kind) {
    if (!file) return;
    try {
      const buf = await decodeFile(file);
      engine.setBuffer(kind, buf, file.name);
      S.files[kind] = file;
      S.buffers[kind] = buf;
      S.peaks[kind] = ENP.Wave.peaks(buf);
      $('mix' + (kind === 'vocal' ? 'Vocal' : 'Inst') + 'Name').textContent = file.name;
      drawWaveEl(kind === 'vocal' ? 'waveMixVocal' : 'waveMixInst', kind, { muted: kind !== 'vocal' });
      updateMixReady();
      $('mixEmpty').hidden = false;
      if (engine.playing) { await engine.play(S.params); startClock(); }
    } catch (err) {
      util.toast('오디오를 읽지 못했습니다: ' + (file ? file.name : ''), 'err');
    }
  }

  function updateMixReady() {
    const ready = engine.ready();
    const pro = PRO();
    $('btnRender').disabled = !ready;
    $('btnAutoMix').disabled = pro ? !(engine.buffers.vocal && engine.buffers.inst) : false;
    $('btnServerMaster').disabled = pro ? !(S.connected && (engine.buffers.vocal || engine.buffers.inst)) : false;
    $('btnDetectKey').disabled = !(S.connected && engine.buffers.inst);
    document.querySelectorAll('.src-dot').forEach(d => {
      d.classList.toggle('on', !!engine.buffers[d.dataset.src]);
    });
    const dur = engine.totalDuration(S.params.offset);
    $('mixDur').textContent = '/ ' + util.fmtTime(dur);
    if (!ready) stopClock();
    if (S.tab === 'mix') drawEQ();
  }

  /* --- param <-> UI --- */
  function syncParamsToUI() {
    const p = S.params;
    $('modClarity').checked = p.clarity.on;
    $('lowcut').value = p.clarity.lowcut; $('lowcutVal').textContent = p.clarity.lowcut + ' Hz';
    $('eqHp').value = p.clarity.lowcut; $('eqHpVal').textContent = p.clarity.lowcut + ' Hz';
    $('gate').value = p.clarity.gate; $('gateVal').textContent = p.clarity.gate + ' dB';
    $('preciseDenoise').checked = !!p.clarity.precise;

    $('modTune').checked = p.tune.on;
    $('tuneKey').value = p.tune.key;
    $('tuneScale').value = p.tune.scale;
    $('tuneSpeed').value = p.tune.speed; $('tuneSpeedVal').textContent = p.tune.speed;
    $('tuneAmount').value = p.tune.amount; $('tuneAmountVal').textContent = p.tune.amount + '%';

    $('modEq').checked = p.eq.on;
    $('eqLow').value = p.eq.low; $('eqLowVal').textContent = (+p.eq.low).toFixed(1) + ' dB';
    $('eqMud').value = p.eq.mud; $('eqMudVal').textContent = (+p.eq.mud).toFixed(1) + ' dB';
    $('eqPres').value = p.eq.presence; $('eqPresVal').textContent = (+p.eq.presence).toFixed(1) + ' dB';
    $('eqAir').value = p.eq.air; $('eqAirVal').textContent = (+p.eq.air).toFixed(1) + ' dB';

    $('modComp').checked = p.comp.on;
    $('compAmount').value = p.comp.amount; $('compVal').textContent = p.comp.amount;
    $('makeup').value = p.comp.makeup; $('makeupVal').textContent = (p.comp.makeup > 0 ? '+' : '') + (+p.comp.makeup).toFixed(1) + ' dB';
    $('modLimiter').checked = p.comp.limiter;

    $('modSpace').checked = p.space.on;
    document.querySelectorAll('#revMode button').forEach(b => b.classList.toggle('on', b.dataset.val === p.space.mode));
    $('revMix').value = p.space.mix; $('revMixVal').textContent = p.space.mix + '%';
    $('revDecay').value = p.space.decay; $('revDecayVal').textContent = (+p.space.decay).toFixed(1) + ' s';
    $('revPre').value = p.space.predelay; $('revPreVal').textContent = p.space.predelay + ' ms';

    $('vocalGain').value = p.vocalGain; $('vocalGainVal').textContent = (p.vocalGain > 0 ? '+' : '') + (+p.vocalGain).toFixed(1) + ' dB';
    $('instGain').value = p.instGain; $('instGainVal').textContent = (p.instGain > 0 ? '+' : '') + (+p.instGain).toFixed(1) + ' dB';
    $('syncOffset').value = p.offset; $('offsetVal').textContent = p.offset + ' ms';
    $('targetPeak').value = p.targetPeak; $('peakVal').textContent = (+p.targetPeak).toFixed(1) + ' dB';
    $('mixFormat').value = p.format;
    if (window.ENP && ENP.pro && ENP.pro.updateUI) ENP.pro.updateUI();

    ['lowcut', 'eqHp', 'gate', 'tuneSpeed', 'tuneAmount', 'eqLow', 'eqMud', 'eqPres', 'eqAir', 'compAmount', 'makeup',
      'revMix', 'revDecay', 'revPre', 'vocalGain', 'instGain', 'syncOffset', 'targetPeak'].forEach(id => util.setRangeFill($(id)));

    document.querySelectorAll('.mod').forEach(m => {
      const map = { clarity: 'modClarity', tune: 'modTune', eq: 'modEq', comp: 'modComp', space: 'modSpace' };
      const key = m.dataset.mod;
      m.classList.toggle('on', !!(S.params[key] && S.params[key].on) && $(map[key]).checked);
    });
  }

  const paramBindings = [
    ['modClarity', 'clarity.on', 'bool'], ['lowcut', 'clarity.lowcut', 'int', 'lowcutVal', ' Hz'],
    ['gate', 'clarity.gate', 'int', 'gateVal', ' dB'], ['preciseDenoise', 'clarity.precise', 'bool'],
    ['modTune', 'tune.on', 'bool'], ['tuneSpeed', 'tune.speed', 'int', 'tuneSpeedVal', ''],
    ['tuneAmount', 'tune.amount', 'int', 'tuneAmountVal', '%'],
    ['modEq', 'eq.on', 'bool'], ['eqHp', 'clarity.lowcut', 'int', 'eqHpVal', ' Hz'],
    ['eqLow', 'eq.low', 'float1', 'eqLowVal', ' dB'],
    ['eqMud', 'eq.mud', 'float1', 'eqMudVal', ' dB'], ['eqPres', 'eq.presence', 'float1', 'eqPresVal', ' dB'],
    ['eqAir', 'eq.air', 'float1', 'eqAirVal', ' dB'],
    ['modComp', 'comp.on', 'bool'], ['compAmount', 'comp.amount', 'int', 'compVal', ''],
    ['makeup', 'comp.makeup', 'float1', 'makeupVal', ' dB'], ['modLimiter', 'comp.limiter', 'bool'],
    ['modSpace', 'space.on', 'bool'], ['revMix', 'space.mix', 'int', 'revMixVal', '%'],
    ['revDecay', 'space.decay', 'float1', 'revDecayVal', ' s'], ['revPre', 'space.predelay', 'int', 'revPreVal', ' ms'],
    ['vocalGain', 'vocalGain', 'float1', 'vocalGainVal', ' dB'], ['instGain', 'instGain', 'float1', 'instGainVal', ' dB'],
    ['syncOffset', 'offset', 'int', 'offsetVal', ' ms'], ['targetPeak', 'targetPeak', 'float1', 'peakVal', ' dB']
  ];

  function setPath(obj, path, val) {
    const parts = path.split('.');
    let cur = obj;
    for (let i = 0; i < parts.length - 1; i++) cur = cur[parts[i]];
    cur[parts[parts.length - 1]] = val;
  }

  paramBindings.forEach(([id, path, type, labelId, unit]) => {
    const el = $(id);
    if (!el) return;
    const ev = (el.type === 'range' || el.tagName === 'SELECT') ? 'input' : 'change';
    on(el, ev, () => {
      let v = el.type === 'checkbox' ? el.checked : el.value;
      if (type === 'int') v = Math.round(+v);
      if (type === 'float1') v = Math.round(+v * 10) / 10;
      setPath(S.params, path, v);
      if (labelId) {
        const shown = (type === 'float1') ? (+v).toFixed(1) : v;
        const sign = (type === 'float1' && v > 0 && unit === ' dB') ? '+' : '';
        $(labelId).textContent = sign + shown + (unit || '');
      }
      util.setRangeFill(el);
      if (path === 'clarity.lowcut') {
        ['lowcut', 'eqHp'].forEach(id2 => {
          if ($(id2) !== el) { $(id2).value = v; util.setRangeFill($(id2)); }
        });
        $('lowcutVal').textContent = v + ' Hz';
        $('eqHpVal').textContent = v + ' Hz';
      }
      document.querySelectorAll('.mod').forEach(m => m.classList.toggle('on', m.querySelector('.switch input').checked));
      engine.update(S.params);
      if (id === 'syncOffset') { $('mixDur').textContent = '/ ' + util.fmtTime(engine.totalDuration(v)); }
      drawEQ(); drawRev();
      document.querySelectorAll('.preset').forEach(p => p.classList.remove('on'));
      saveLS();
    });
  });

  on($('tuneKey'), 'change', () => { S.params.tune.key = $('tuneKey').value; saveLS(); });
  on($('tuneScale'), 'change', () => { S.params.tune.scale = $('tuneScale').value; saveLS(); });
  on($('mixFormat'), 'change', () => { S.params.format = $('mixFormat').value; saveLS(); });
  document.querySelectorAll('#revMode button').forEach(b => on(b, 'click', () => {
    S.params.space.mode = b.dataset.val;
    document.querySelectorAll('#revMode button').forEach(x => x.classList.toggle('on', x === b));
    engine.update(S.params); drawRev(); saveLS();
    document.querySelectorAll('.preset').forEach(p => p.classList.remove('on'));
  }));

  /* --- presets --- */
  const PRESETS = {
    kpop: {
      clarity: { on: true, lowcut: 95, gate: -58, precise: false },
      tune: { on: true, speed: 72, amount: 100, key: 'auto', scale: 'major' },
      eq: { on: true, low: 1, mud: -2, presence: 2.5, air: 2 },
      comp: { on: true, amount: 50, makeup: 2, limiter: true },
      space: { on: true, mode: 'plate', mix: 12, decay: 1.8, predelay: 20 }
    },
    ballad: {
      clarity: { on: true, lowcut: 78, gate: -60, precise: true },
      tune: { on: true, speed: 40, amount: 85, key: 'auto', scale: 'major' },
      eq: { on: true, low: 0.5, mud: -1.5, presence: 2, air: 3 },
      comp: { on: true, amount: 35, makeup: 1.5, limiter: true },
      space: { on: true, mode: 'hall', mix: 26, decay: 3.4, predelay: 34 }
    },
    trap: {
      clarity: { on: true, lowcut: 120, gate: -50, precise: false },
      tune: { on: true, speed: 95, amount: 100, key: 'auto', scale: 'minor' },
      eq: { on: true, low: 2, mud: -3.5, presence: 3, air: 1.5 },
      comp: { on: true, amount: 70, makeup: 3, limiter: true },
      space: { on: true, mode: 'plate', mix: 8, decay: 1.2, predelay: 8 }
    },
    live: {
      clarity: { on: true, lowcut: 90, gate: -55, precise: false },
      tune: { on: true, speed: 28, amount: 60, key: 'auto', scale: 'major' },
      eq: { on: true, low: 0, mud: -1, presence: 1.5, air: 2.5 },
      comp: { on: true, amount: 30, makeup: 1, limiter: true },
      space: { on: true, mode: 'ambient', mix: 22, decay: 4.5, predelay: 46 }
    }
  };
  PRESETS.basic = (() => {
    const d = JSON.parse(JSON.stringify(DEFAULT_PARAMS));
    return { clarity: d.clarity, tune: d.tune, eq: d.eq, comp: d.comp, space: d.space };
  })();
  document.querySelectorAll('.preset').forEach(btn => on(btn, 'click', () => {
    const key = btn.dataset.preset;
    /* Free는 기본 믹싱 프리셋만 — 선별 프리셋은 Pro 잠금 */
    if (key !== 'basic' && !PRO()) {
      if (ENP.pro) ENP.pro.openUpgrade('preset', { label: btn.dataset.proLabel || btn.textContent.trim() });
      return;
    }
    const p = PRESETS[key];
    if (!p) return;
    Object.assign(S.params.clarity, p.clarity);
    Object.assign(S.params.tune, p.tune);
    Object.assign(S.params.eq, p.eq);
    Object.assign(S.params.comp, p.comp);
    Object.assign(S.params.space, p.space);
    if (key === 'basic') {
      S.params.vocalGain = 0; S.params.instGain = 0; S.params.offset = 0; S.params.targetPeak = -1;
    }
    document.querySelectorAll('.preset').forEach(x => x.classList.toggle('on', x === btn));
    syncParamsToUI();
    engine.update(S.params);
    drawEQ(); drawRev();
    saveLS();
    const name = (btn.childNodes[0] && btn.childNodes[0].textContent ? btn.childNodes[0].textContent : btn.textContent).trim();
    util.toast(key === 'basic' ? '기본 프리셋 적용' : ('프리셋 적용 · ' + name), 'ok');
    if (!S.connected && S.params.tune.on) {
      $('tuneNote').textContent = '이 프리셋의 오토튠(강도 ' + S.params.tune.amount + '%)은 서버 연결 시 적용됩니다.';
    }
  }));

  /* --- auto mix --- */
  on($('btnAutoMix'), 'click', async () => {
    if (!(engine.buffers.vocal && engine.buffers.inst)) return util.toast('보컬과 MR을 먼저 넣어 주세요.', 'err');
    const btn = $('btnAutoMix');
    btn.disabled = true;
    const original = btn.innerHTML;
    btn.innerHTML = '<span class="spin"></span> 분석 중…';
    try {
      await sleep(60);
      const va = ENP.analyzeBuffer(engine.buffers.vocal);
      const ma = ENP.analyzeBuffer(engine.buffers.inst);
      const auto = ENP.autoMixParams(va, ma);

      S.params.vocalGain = util.round(auto.vocalGain, 1);
      S.params.instGain = auto.instGain;
      S.params.clarity.lowcut = auto.clarity.lowcut;
      S.params.clarity.gate = auto.clarity.gate;
      S.params.eq.low = auto.eq.low;
      S.params.eq.mud = auto.eq.mud;
      S.params.eq.presence = auto.eq.presence;
      S.params.eq.air = auto.eq.air;
      S.params.comp.amount = auto.comp.amount;
      S.params.comp.makeup = auto.comp.makeup;
      S.params.space.mode = auto.space.mode;
      S.params.space.mix = auto.space.mix;
      S.params.space.decay = auto.space.decay;
      S.params.space.predelay = auto.space.predelay;
      syncParamsToUI();
      engine.update(S.params);
      drawEQ(); drawRev();

      // key detection via backend when available
      let keyLabel = '—';
      if (S.connected && S.files.inst) {
        try {
          const fd = new FormData();
          fd.append('audio', S.files.inst, S.files.inst.name || 'mr.wav');
          const r = await postForm('/analyze', fd, 60000);
          if (r && r.key) {
            const names = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
            S.params.tune.key = names[r.key_index] || 'auto';
            S.params.tune.scale = r.scale || 'major';
            $('tuneKey').value = S.params.tune.key;
            $('tuneScale').value = S.params.tune.scale;
            $('keyResult').hidden = false;
            $('keyText').textContent = (names[r.key_index] || '?') + ' ' + (r.scale === 'minor' ? 'Minor' : 'Major') +
              (r.confidence ? ' · ' + Math.round(r.confidence * 100) + '%' : '');
            keyLabel = (names[r.key_index] || '?') + ' ' + (r.scale === 'minor' ? 'min' : 'maj');
          }
        } catch (e) {}
      }

      const modeNames = { hall: 'Concert Hall', plate: 'Bright Plate', ambient: 'Dreamy Ambient' };
      const rep = $('autoMixReport');
      rep.hidden = false;
      rep.innerHTML = [
        ['보컬 게인', (S.params.vocalGain > 0 ? '+' : '') + S.params.vocalGain.toFixed(1) + ' dB', 'accent'],
        ['MR RMS', auto.report.mrRmsDb.toFixed(1) + ' dB', ''],
        ['보컬 RMS', auto.report.vocalRmsDb.toFixed(1) + ' dB', ''],
        ['HPF', auto.report.lowcut + ' Hz', 'ok'],
        ['Mud', auto.report.mud.toFixed(1) + ' dB', ''],
        ['Presence', '+' + auto.report.presence.toFixed(1) + ' dB', ''],
        ['Air', '+' + auto.report.air.toFixed(1) + ' dB', ''],
        ['Comp', String(auto.report.amount), ''],
        ['Reverb', modeNames[auto.report.mode] + ' ' + auto.report.mix + '%', 'accent'],
        ['Decay', auto.report.decay.toFixed(1) + ' s', ''],
        ['Key', keyLabel, 'ok']
      ].map(([k, v, cls]) => '<div class="rep ' + cls + '"><span>' + k + '</span><b>' + util.esc(v) + '</b></div>').join('');

      util.toast('MR에 맞춰 자동 세팅했습니다' + (S.connected ? ' · 키까지 반영' : ''), 'ok', 3600);
    } catch (e) {
      util.toast('자동 분석 실패: ' + e.message, 'err', 4000);
    } finally {
      btn.innerHTML = original;
      btn.disabled = !(engine.buffers.vocal && engine.buffers.inst);
    }
  });

  /* --- transport --- */
  on($('btnPlay'), 'click', async () => {
    if (!engine.ready()) return util.toast('보컬 또는 MR을 넣어 주세요.', 'err');
    if (engine.playing) {
      engine.stop();
      $('btnPlay').innerHTML = '<svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor"><path d="M8 5.2v13.6L19 12z"/></svg>';
      $('mixTime').textContent = '0:00.0';
      redrawAllWaves();
      return;
    }
    try {
      await engine.play(S.params);
      $('btnPlay').innerHTML = '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><rect x="6" y="5" width="4" height="14" rx="1.2"/><rect x="14" y="5" width="4" height="14" rx="1.2"/></svg>';
      startClock();
    } catch (e) {
      util.toast('재생 실패: ' + e.message, 'err');
    }
  });

  function startClock() {
    stopClock();
    const tick = () => {
      if (!engine.playing) return;
      const pos = engine.position();
      $('mixTime').textContent = util.fmtTime(pos);
      const total = engine.duration || 1;
      if (S.peaks.vocal && engine.buffers.vocal) {
        ENP.Wave.draw($('waveMixVocal'), S.peaks.vocal, { progress: pos / total });
      }
      if (S.peaks.inst && engine.buffers.inst) {
        ENP.Wave.draw($('waveMixInst'), S.peaks.inst, { progress: pos / total, muted: true });
      }
      if (pos >= total - 0.02) {
        engine.stop();
        $('btnPlay').innerHTML = '<svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor"><path d="M8 5.2v13.6L19 12z"/></svg>';
        $('mixTime').textContent = '0:00.0';
        redrawAllWaves();
        return;
      }
      S.raf = requestAnimationFrame(tick);
    };
    S.raf = requestAnimationFrame(tick);
  }
  function stopClock() { if (S.raf) cancelAnimationFrame(S.raf); S.raf = 0; }

  /* --- render --- */
  on($('btnRender'), 'click', async () => {
    if (!engine.ready()) return;
    const btn = $('btnRender');
    btn.disabled = true;
    const label = btn.textContent;
    btn.textContent = '렌더링…';
    try {
      await sleep(40);
      if (!PRO()) {
        /* Free: 저음질(MP3 96 kbps · 32 kHz) 렌더 — 무손실 WAV는 Pro */
        const rendered = await engine.render(S.params, { sampleRate: ENP.pro.MP3_RENDER_SR, targetPeak: S.params.targetPeak });
        const mp3 = await ENP.pro.encodeMP3(rendered, ENP.pro.MP3_KBPS);
        const name = 'enp-rvc-mix-' + Date.now() + '.mp3';
        S.resultBlob = mp3;
        const url = URL.createObjectURL(mp3);
        $('mixEmpty').hidden = true;
        $('waveMixOut').hidden = false;
        $('mixResultAudio').hidden = false;
        $('mixResultAudio').src = url;
        $('mixResultActions').hidden = false;
        if ($('dlMixLow')) { $('dlMixLow').href = url; $('dlMixLow').download = name; }
        $('mixResultChip').textContent = 'MP3 96 kbps · Free';
        $('mixResultMeta').textContent = util.fmtTime(rendered.duration) + ' · ' + util.fmtBytes(mp3.size);
        S.peaks.out = ENP.Wave.peaks(rendered);
        drawWaveEl('waveMixOut', 'out');
        util.toast('저음질 MP3 렌더 완료 (' + util.fmtBytes(mp3.size) + ') · 무손실 WAV는 Pro', 'ok', 3600);
        return;
      }
      const fmt = S.params.format === 'wav16' ? 'wav16' : 'wav24';
      const sr = fmt === 'wav16' ? 44100 : 48000;
      const rendered = await engine.render(S.params, { sampleRate: sr, targetPeak: S.params.targetPeak });
      const blob = fmt === 'wav16' ? ENP.encodeWAV16(rendered) : ENP.encodeWAV24(rendered);
      const name = 'enp-rvc-mix-' + Date.now() + '.wav';
      S.resultBlob = blob;
      const url = URL.createObjectURL(blob);
      $('mixEmpty').hidden = true;
      $('waveMixOut').hidden = false;
      $('mixResultAudio').hidden = false;
      $('mixResultAudio').src = url;
      $('mixResultActions').hidden = false;
      $('dlMix').href = url;
      $('dlMix').download = name;
      $('mixResultChip').textContent = fmt === 'wav16' ? 'WAV 16-bit' : 'WAV 24-bit';
      $('mixResultMeta').textContent = util.fmtTime(rendered.duration) + ' · ' + util.fmtBytes(blob.size);
      S.peaks.out = ENP.Wave.peaks(rendered);
      drawWaveEl('waveMixOut', 'out');
      util.toast('합본 WAV 렌더 완료 (' + util.fmtBytes(blob.size) + ')', 'ok', 3200);
    } catch (e) {
      util.toast('렌더 실패: ' + e.message, 'err', 4200);
    } finally {
      btn.textContent = label;
      btn.disabled = !engine.ready();
    }
  });

  /* --- server master --- */
  on($('btnServerMaster'), 'click', async () => {
    if (!S.connected) return util.toast('백엔드를 먼저 연결하세요.', 'err');
    if (!S.files.vocal && !S.files.inst) return util.toast('보컬 또는 MR 파일이 필요합니다.', 'err');
    const btn = $('btnServerMaster');
    btn.disabled = true;
    const prevHTML = btn.innerHTML;
    btn.textContent = 'GPU 마스터링 중…';
    $('mixLog').hidden = false;
    $('mixLog').textContent = '서버에서 정밀 마스터링을 시작합니다 (노이즈 제거 · 오토튠 · EQ · 리버브).';
    try {
      const fd = new FormData();
      if (S.files.vocal) fd.append('vocal', S.files.vocal, S.files.vocal.name || 'vocal.wav');
      if (S.files.inst) fd.append('inst', S.files.inst, S.files.inst.name || 'mr.wav');
      const payload = JSON.parse(JSON.stringify(S.params));
      payload.offset = S.params.offset;
      fd.append('params', JSON.stringify(payload));
      const job = await postForm('/master', fd, 20 * 60000);
      const done = await pollJob(job.job_id, 'master');
      const res = done.result || {};
      const url = absUrl(res.output);
      const name = res.output_name || 'enp-master.wav';
      const r = await fetch(url);
      const blob = await r.blob();
      const ab = await blob.arrayBuffer();
      await engine.ensureCtx();
      const buf = await engine.ctx.decodeAudioData(ab);
      S.resultBlob = blob;
      const objUrl = URL.createObjectURL(blob);
      $('mixEmpty').hidden = true;
      $('waveMixOut').hidden = false;
      $('mixResultAudio').hidden = false;
      $('mixResultAudio').src = objUrl;
      $('mixResultActions').hidden = false;
      $('dlMix').href = objUrl;
      $('dlMix').download = name;
      $('mixResultChip').textContent = 'GPU MASTER';
      $('mixResultMeta').textContent = util.fmtTime(buf.duration) + ' · ' + util.fmtBytes(blob.size);
      S.peaks.out = ENP.Wave.peaks(buf);
      drawWaveEl('waveMixOut', 'out');
      if (res.key) {
        $('keyResult').hidden = false;
        $('keyText').textContent = res.key + (res.confidence ? ' · ' + Math.round(res.confidence * 100) + '%' : '');
      }
      $('mixLog').textContent = (res.log || '') + '\n마스터링 완료: ' + name;
      $('mixLog').scrollTop = $('mixLog').scrollHeight;
      util.toast('서버 정밀 마스터링 완료', 'ok', 3400);
    } catch (e) {
      $('mixLog').textContent += '\n[오류] ' + e.message;
      util.toast('마스터링 실패: ' + e.message, 'err', 4500);
    } finally {
      btn.innerHTML = prevHTML;
      btn.disabled = PRO() ? !(S.connected && (engine.buffers.vocal || engine.buffers.inst)) : false;
    }
  });

  /* --- detect key --- */
  on($('btnDetectKey'), 'click', async () => {
    if (!S.connected || !S.files.inst) return util.toast('MR 파일과 백엔드가 필요합니다.', 'err');
    const btn = $('btnDetectKey');
    btn.disabled = true;
    btn.textContent = '감지 중…';
    try {
      const fd = new FormData();
      fd.append('audio', S.files.inst, S.files.inst.name || 'mr.wav');
      const r = await postForm('/analyze', fd, 60000);
      const names = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
      const key = names[r.key_index] || 'C';
      S.params.tune.key = key;
      S.params.tune.scale = r.scale || 'major';
      $('tuneKey').value = key;
      $('tuneScale').value = S.params.tune.scale;
      $('keyResult').hidden = false;
      $('keyText').textContent = key + ' ' + (S.params.tune.scale === 'minor' ? 'Minor' : 'Major') +
        ' · 신뢰도 ' + Math.round((r.confidence || 0) * 100) + '%';
      saveLS();
      util.toast('키 감지: ' + key + ' ' + S.params.tune.scale, 'ok');
    } catch (e) {
      util.toast('키 감지 실패: ' + e.message, 'err');
    } finally {
      btn.textContent = 'MR에서 감지';
      btn.disabled = !(S.connected && !!S.files.inst);
    }
  });

  /* ======================= EQ curve & reverb visual ======================= */
  let eqCtx = null, eqNodes = null;
  function initEQ() {
    try {
      eqCtx = new OfflineAudioContext(1, 256, 48000);
      const mk = (type) => { const f = eqCtx.createBiquadFilter(); f.type = type; return f; };
      eqNodes = {
        hp: mk('highpass'), low: mk('lowshelf'), mud: mk('peaking'),
        pres: mk('peaking'), air: mk('highshelf')
      };
      eqNodes.hp.Q.value = 0.707;
      eqNodes.mud.Q.value = 1.0;
      eqNodes.pres.Q.value = 1.1;
    } catch (e) { eqCtx = null; }
  }

  function drawEQ() {
    const canvas = $('eqCurve');
    if (!canvas) return;
    if (!eqCtx) initEQ();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const rect = canvas.getBoundingClientRect();
    const w = Math.max(120, Math.round(rect.width || 320));
    const h = Math.max(80, Math.round(rect.height || 132));
    if (canvas.width !== w * dpr || canvas.height !== h * dpr) {
      canvas.width = w * dpr; canvas.height = h * dpr;
    }
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const p = S.params.eq;
    const N = 220;
    const freqs = new Float32Array(N);
    const fmin = 20, fmax = 20000;
    for (let i = 0; i < N; i++) freqs[i] = fmin * Math.pow(fmax / fmin, i / (N - 1));

    let db = new Float32Array(N);
    if (eqCtx && eqNodes) {
      const hp = eqNodes.hp, lo = eqNodes.low, mu = eqNodes.mud, pr = eqNodes.pres, ai = eqNodes.air;
      hp.frequency.value = S.params.clarity.lowcut;
      lo.frequency.value = 120; lo.gain.value = p.low;
      mu.frequency.value = 350; mu.gain.value = p.mud;
      pr.frequency.value = 3200; pr.gain.value = p.presence;
      ai.frequency.value = 10000; ai.gain.value = p.air;
      const mag = new Float32Array(N), phase = new Float32Array(N);
      const tmp = new Float32Array(N);
      [hp, lo, mu, pr, ai].forEach(f => {
        f.getFrequencyResponse(freqs, mag, phase);
        for (let i = 0; i < N; i++) {
          const m = Math.max(mag[i], 1e-6);
          db[i] += 20 * Math.log10(m);
        }
      });
    }

    const xOf = i => (Math.log(freqs[i] / fmin) / Math.log(fmax / fmin)) * w;
    const yOf = v => h / 2 - (v / 18) * (h / 2 - 8);

    // grid
    ctx.strokeStyle = 'rgba(255,255,255,.06)';
    ctx.lineWidth = 1;
    [20, 100, 1000, 10000].forEach(f => {
      const x = (Math.log(f / fmin) / Math.log(fmax / fmin)) * w;
      ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h); ctx.stroke();
    });
    [-12, -6, 0, 6, 12].forEach(v => {
      const y = yOf(v);
      ctx.strokeStyle = v === 0 ? 'rgba(255,255,255,.16)' : 'rgba(255,255,255,.055)';
      ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke();
    });

    // fill
    const grad = ctx.createLinearGradient(0, 0, w, 0);
    grad.addColorStop(0, 'rgba(167,139,250,.42)');
    grad.addColorStop(.6, 'rgba(167,139,250,.20)');
    grad.addColorStop(1, 'rgba(34,211,238,.34)');
    ctx.beginPath();
    ctx.moveTo(0, h / 2);
    for (let i = 0; i < N; i++) ctx.lineTo(xOf(i), yOf(db[i]));
    ctx.lineTo(w, h / 2);
    ctx.closePath();
    ctx.fillStyle = grad;
    ctx.fill();

    // curve
    const stroke = ctx.createLinearGradient(0, 0, w, 0);
    stroke.addColorStop(0, '#c4b5fd');
    stroke.addColorStop(.65, '#a78bfa');
    stroke.addColorStop(1, '#22d3ee');
    ctx.beginPath();
    for (let i = 0; i < N; i++) {
      const x = xOf(i), y = yOf(db[i]);
      i ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
    }
    ctx.strokeStyle = stroke;
    ctx.lineWidth = 2;
    ctx.lineJoin = 'round';
    ctx.shadowColor = 'rgba(124,92,246,.7)';
    ctx.shadowBlur = 8;
    ctx.stroke();
    ctx.shadowBlur = 0;

    // HPF corner marker
    const hx = (Math.log(util.clamp(S.params.clarity.lowcut, 20, 200) / fmin) / Math.log(fmax / fmin)) * w;
    ctx.save();
    ctx.setLineDash([3, 4]);
    ctx.strokeStyle = 'rgba(167,139,250,.45)';
    ctx.beginPath(); ctx.moveTo(hx, 6); ctx.lineTo(hx, h - 6); ctx.stroke();
    ctx.restore();
    ctx.beginPath();
    ctx.moveTo(hx - 4, h - 8); ctx.lineTo(hx + 4, h - 8); ctx.lineTo(hx, h - 15);
    ctx.closePath();
    ctx.fillStyle = 'rgba(167,139,250,.75)'; ctx.fill();

    // band handles
    const handles = [
      { f: 120, v: p.low, c: '#a78bfa' },
      { f: 350, v: p.mud, c: '#8b9cff' },
      { f: 3200, v: p.presence, c: '#67e8f9' },
      { f: 10000, v: p.air, c: '#22d3ee' }
    ];
    handles.forEach(hd => {
      const x = (Math.log(hd.f / fmin) / Math.log(fmax / fmin)) * w;
      const y = yOf(hd.v);
      ctx.beginPath(); ctx.arc(x, y, 4, 0, Math.PI * 2);
      ctx.fillStyle = hd.c; ctx.fill();
      ctx.strokeStyle = 'rgba(0,0,0,.5)'; ctx.lineWidth = 1; ctx.stroke();
    });
  }

  function drawRev() {
    const canvas = $('revCanvas');
    if (!canvas) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const rect = canvas.getBoundingClientRect();
    const w = Math.max(80, Math.round(rect.width || 300));
    const h = Math.max(30, Math.round(rect.height || 46));
    if (canvas.width !== w * dpr || canvas.height !== h * dpr) {
      canvas.width = w * dpr; canvas.height = h * dpr;
    }
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const sp = S.params.space;
    const mode = ENP.REVERB_MODES[sp.mode] || ENP.REVERB_MODES.hall;
    const decay = util.clamp(sp.decay, 0.3, 10);
    const preMs = util.clamp(sp.predelay, 0, 200);
    const total = decay * 1000 + preMs + 60;
    const preX = (preMs / total) * w;

    // pre-delay zone
    ctx.fillStyle = 'rgba(255,255,255,.05)';
    ctx.fillRect(0, 0, preX, h);
    ctx.fillStyle = 'rgba(255,255,255,.28)';
    ctx.fillRect(preX, 4, 1, h - 8);

    // decaying IR bars (mirrored around the centre line)
    const barW = 3;
    const n = Math.max(24, Math.floor((w - preX) / 4));
    for (let i = 0; i < n; i++) {
      const t = i / n;
      const x = preX + (t * (w - preX));
      const env = Math.exp(-t * 3.0) * (1 - Math.exp(-t * 14 + 0.001));
      const jitter = 0.72 + ((i * 37) % 11) / 26;
      const v = Math.min(1, Math.max(0.07, env * jitter));
      const bh = v * (h - 10);
      const g = ctx.createLinearGradient(x, 0, x, h);
      g.addColorStop(0, 'rgba(196,181,253,.95)');
      g.addColorStop(0.5, 'rgba(167,139,250,.8)');
      g.addColorStop(1, 'rgba(34,211,238,.7)');
      ctx.fillStyle = g;
      ctx.fillRect(x, (h - bh) / 2, barW, bh);
    }
    ctx.fillStyle = 'rgba(255,255,255,.10)';
    ctx.fillRect(0, h / 2, preX, 1);
    const cap = $( 'revCaption');
    if (cap) cap.textContent = mode.label + ' · ' + decay.toFixed(1) + ' s · ' + Math.round(preMs) + ' ms pre-delay';
  }

  /* ======================= modal / guide ======================= */
  function openModal(html, title) {
    $('modalTitle').textContent = title || '사용법';
    $('modalBody').innerHTML = html;
    $('modalBody').scrollTop = 0;
    $('modal').hidden = false;
    document.body.style.overflow = 'hidden';
    wireModalLinks();
  }
  function closeModal() {
    $('modal').hidden = true;
    document.body.style.overflow = '';
  }
  on($('modalClose'), 'click', closeModal);
  on($('modal'), 'click', e => { if (e.target === $('modal')) closeModal(); });
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && !$('modal').hidden) closeModal(); });

  /* 사용법 ↔ 백엔드 세부 설정: 모달 안에서 내용을 바꿔 끼웁니다(중첩 모달 없이). */
  let helpDevice = 'mobile';
  function preferredDevice() {
    let saved = '';
    try { saved = localStorage.getItem('enp-rvc.device') || ''; } catch (e) {}
    if (saved === 'mobile' || saved === 'pc') return saved;
    return isTouchish() ? 'mobile' : 'pc';
  }
  function isTouchish() {
    try {
      if (window.matchMedia('(hover: none) and (pointer: coarse)').matches) return true;
    } catch (e) {}
    return /iPhone|iPad|iPod|Android/i.test(navigator.userAgent || '');
  }
  function setHelpDevice(dev) {
    const seg = $('helpDevSeg');
    if (!seg) return;
    helpDevice = dev === 'pc' ? 'pc' : 'mobile';
    seg.querySelectorAll('button').forEach(b => {
      const active = b.dataset.device === dev;
      b.classList.toggle('on', active);
      b.setAttribute('aria-selected', String(active));
    });
    document.querySelectorAll('#modalBody [data-device-pane]').forEach(p => {
      p.hidden = p.dataset.devicePane !== dev;
    });
    const tech = $('helpTech');
    if (tech) tech.textContent = helpDevice === 'pc' ? '로컬 GPU 설치·문제 해결 보기 →' : '코랩 세부 설정 보기 →';
  }
  function openHelp() {
    openModal($('tplHelp').innerHTML, '사용법');
    setHelpDevice(preferredDevice());
  }
  function openGuide() {
    if (helpDevice === 'pc') openModal($('tplGuidePc').innerHTML, '로컬 GPU로 실행');
    else openModal($('tplGuide').innerHTML, '코랩 GPU 연결 상세');
  }
  function wireModalLinks() {
    on($('helpTech'), 'click', openGuide);
    on($('guideBack'), 'click', openHelp);
    on($('guideBack2'), 'click', openHelp);
    on($('helpMixOnly'), 'click', () => {
      closeModal();
      setTab('mix');
      util.toast('합치기는 브라우저에서 바로 동작합니다', 'ok');
    });
    const seg = $('helpDevSeg');
    if (seg) {
      seg.querySelectorAll('button').forEach(b => on(b, 'click', () => {
        setHelpDevice(b.dataset.device);
        try { localStorage.setItem('enp-rvc.device', b.dataset.device); } catch (e) {}
        $('modalBody').scrollTop = 0;
      }));
    }
  }
  on($('btnGuide'), 'click', openHelp);
  on($('btnGuide2'), 'click', openHelp);

  /* ======================= generic helpers ======================= */
  function enableDrop(zone, cb, zoneId, multi) {
    if (!zone) return;
    ['dragenter', 'dragover'].forEach(ev => zone.addEventListener(ev, e => {
      e.preventDefault(); e.stopPropagation(); zone.classList.add('drag');
    }));
    ['dragleave', 'drop'].forEach(ev => zone.addEventListener(ev, e => {
      e.preventDefault(); e.stopPropagation();
      if (ev === 'dragleave' && zone.contains(e.relatedTarget)) return;
      zone.classList.remove('drag');
    }));
    zone.addEventListener('drop', e => {
      const files = Array.from(e.dataTransfer.files || []);
      if (!files.length) return;
      if (multi) { if (cb) cb(files); return; }
      if (cb) cb(files[0]);
      else {
        // route into the zone's own file input
        const id = zone.getAttribute('for');
        const input = id ? $(id) : null;
        if (input) {
          const dt = new DataTransfer();
          files.forEach(f => dt.items.add(f));
          input.files = dt.files;
          input.dispatchEvent(new Event('change'));
        }
      }
    });
  }

  /* connection UI */
  on($('connBtn'), 'click', () => {
    $('connPanel').hidden = !$('connPanel').hidden;
    $('connBtn').setAttribute('aria-expanded', String(!$('connPanel').hidden));
  });
  on($('btnTest'), 'click', () => testConnection(false));
  on($('btnSaveUrl'), 'click', () => {
    S.base = normBase($('backendUrl').value);
    $('backendUrl').value = S.base;
    saveLS();
    util.toast('URL을 저장했습니다', 'ok');
  });
  on($('backendUrl'), 'keydown', e => { if (e.key === 'Enter') testConnection(false); });
  document.querySelectorAll('.tab').forEach(b => on(b, 'click', () => setTab(b.dataset.tab)));

  /* resize redraw */
  let rz;
  window.addEventListener('resize', () => {
    clearTimeout(rz);
    rz = setTimeout(() => {
      drawEQ(); drawRev();
      redrawAllWaves();
      if (S.peaks.out) drawWaveEl('waveMixOut', 'out');
    }, 140);
  });

  /* ============ one-tap link: ?backend=https://xxxx.trycloudflare.com ============ */
  function takeBackendParam() {
    let raw = '';
    try { raw = (new URLSearchParams(location.search).get('backend') || '').trim(); } catch (e) { return ''; }
    if (!raw) return '';
    try { raw = decodeURIComponent(raw).trim(); } catch (e) {}
    let cand = raw;
    if (!/^https?:\/\//i.test(cand)) {
      // 링크 없이 호스트만 붙여넣은 경우(예: xxxx.trycloudflare.com)는 https 로 봅니다.
      if (!/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::\d+)?(?:[/?#].*)?$/i.test(cand)) return '';
      cand = 'https://' + cand;
    }
    let u;
    try { u = new URL(cand); } catch (e) { return ''; }
    if (!/^https?:$/.test(u.protocol) || !u.hostname) return '';
    return (u.origin + u.pathname).replace(/\/+$/, '');
  }

  // 주소창에서 backend 파라미터만 지우고 나머지(해시·다른 파라미터)는 남깁니다.
  function stripBackendParam() {
    try {
      const p = new URLSearchParams(location.search);
      p.delete('backend');
      const q = p.toString();
      history.replaceState(null, '', location.pathname + (q ? '?' + q : '') + location.hash);
    } catch (e) {}
  }

  /* ======================= boot ======================= */
  let booted = false;
  function boot() {
    if (booted) return;
    booted = true;
    loadLS();
    const autoBase = takeBackendParam();
    if (autoBase) {
      S.base = autoBase;
      stripBackendParam();
    }
    $('backendUrl').value = S.base;
    if (autoBase) {
      util.toast('링크로 백엔드에 연결 중…');
      try { saveLS(); } catch (e) {}
    }
    if (!S.files.trainFiles) $('btnTrain').disabled = true;
    syncParamsToUI();
    initEQ();
    drawEQ(); drawRev();
    redrawAllWaves();
    util.setRangeFill($('trainEpochs'));
    $('epochVal').textContent = $('trainEpochs').value;
    updateMixReady();
    setConn('off', '백엔드 미연결');
    updateConvReady();
    if (window.ENP && ENP.pro) ENP.pro.updateUI();
    window.addEventListener('enp-plan-change', () => { updateMixReady(); if (window.ENP && ENP.pro) ENP.pro.updateUI(); });

    if (!autoBase && !localStorage.getItem('enp-rvc.guided')) {
      // 처음 온 사람은 사용법을 한 번만 먼저 보여 줍니다 (원탭 링크로 들어온 경우는 바로 연결되므로 건너뜀)
      setTimeout(() => {
        try { localStorage.setItem('enp-rvc.guided', '1'); } catch (e) {}
        if (!$('modal').hidden) return;
        openHelp();
      }, 900);
    }

    if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
      navigator.serviceWorker.register('sw.js').catch(() => {});
    }

    if (S.base) testConnection(true);

    window.addEventListener('beforeunload', () => { try { engine.stop(); } catch (e) {} });
  }

  window.ENP.app = {
    state: S, engine, setTab, testConnection, syncParamsToUI, drawEQ, drawRev,
    loadMixFile, autoMix: () => $('btnAutoMix').click(), setParams: (p) => { mergeParams(p); syncParamsToUI(); engine.update(S.params); drawEQ(); drawRev(); }
  };

  document.addEventListener('DOMContentLoaded', boot);
  if (document.readyState !== 'loading') boot();
})();
