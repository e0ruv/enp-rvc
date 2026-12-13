/* ENP RVC · WebAudio vocal chain (Waves-style), IR reverb, offline render, analysis */
(function () {
  'use strict';
  const ENP = (window.ENP = window.ENP || {});
  const util = ENP.util;

  /* ---------------- reverb modes (Valhalla-style) ---------------- */
  const REVERB_MODES = {
    hall: {
      label: 'Concert Hall',
      damp: 0.22,
      tailPow: 2.1,
      swell: 0.012,
      early: [
        { t: 0.011, g: 0.42 }, { t: 0.019, g: 0.33 }, { t: 0.027, g: 0.26 },
        { t: 0.041, g: 0.2 }, { t: 0.058, g: 0.15 }, { t: 0.077, g: 0.11 }
      ],
      predelayBias: 1.0
    },
    plate: {
      label: 'Bright Plate',
      damp: 0.62,
      tailPow: 2.5,
      swell: 0.004,
      early: [
        { t: 0.004, g: 0.36 }, { t: 0.008, g: 0.3 }, { t: 0.012, g: 0.24 },
        { t: 0.017, g: 0.2 }, { t: 0.022, g: 0.16 }, { t: 0.03, g: 0.12 }
      ],
      predelayBias: 0.55
    },
    ambient: {
      label: 'Dreamy Ambient',
      damp: 0.10,
      tailPow: 1.55,
      swell: 0.16,
      early: [
        { t: 0.03, g: 0.18 }, { t: 0.07, g: 0.14 }, { t: 0.12, g: 0.1 }
      ],
      predelayBias: 1.5
    }
  };

  function makeIR(ctx, space) {
    const mode = REVERB_MODES[space.mode] || REVERB_MODES.hall;
    const decay = util.clamp(+space.decay || 1.4, 0.3, 10);
    const preMs = util.clamp(+space.predelay || 0, 0, 200) * mode.predelayBias;
    const sr = ctx.sampleRate;
    const pre = Math.round((preMs / 1000) * sr);
    const tailLen = Math.max(Math.round(0.3 * sr), Math.round(decay * sr));
    const len = tailLen + pre + 16;
    const buf = ctx.createBuffer(2, len, sr);

    for (let ch = 0; ch < 2; ch++) {
      const d = buf.getChannelData(ch);
      let lp = 0;
      let seed = ch ? 0.7123 : 0.3177;
      for (let i = 0; i < tailLen; i++) {
        const t = i / sr;
        seed = (seed * 16807) % 2147483647;
        const noise = (seed / 2147483647) * 2 - 1;
        lp += (noise - lp) * mode.damp;
        const decayEnv = Math.exp((-t / Math.max(0.12, decay)) * 2.6);
        const shape = Math.pow(1 - i / tailLen, mode.tailPow) * 0.7 + 0.3;
        const swell = 1 - Math.exp(-t / Math.max(0.004, mode.swell * decay));
        d[pre + i] = lp * decayEnv * shape * swell * 0.9;
      }
      // early reflections
      const off = ch ? 0.0013 : 0;
      mode.early.forEach(e => {
        const idx = Math.round(pre + (e.t + off) * sr);
        if (idx < len) d[idx] += e.g * (ch ? 0.85 : 1);
      });
    }
    // energy normalise
    let sum = 0;
    for (let ch = 0; ch < 2; ch++) {
      const d = buf.getChannelData(ch);
      for (let i = 0; i < len; i++) sum += d[i] * d[i];
    }
    const norm = 1 / Math.sqrt(sum / (len * 2) || 1);
    for (let ch = 0; ch < 2; ch++) {
      const d = buf.getChannelData(ch);
      for (let i = 0; i < len; i++) d[i] *= norm * 0.55;
    }
    return buf;
  }

  /* ---------------- noise gate worklet ---------------- */
  const GATE_SRC = `
class ENPGate extends AudioWorkletProcessor {
  constructor() {
    super();
    this.env = 0;
    this.gain = 1;
    this.atk = 1 - Math.exp(-1 / (0.002 * sampleRate));
    this.rel = 1 - Math.exp(-1 / (0.10 * sampleRate));
    this.sm = 1 - Math.exp(-1 / (0.012 * sampleRate));
  }
  process(inputs, outputs, params) {
    const input = inputs[0], output = outputs[0];
    if (!input || !input.length) return true;
    const th = params.threshold && params.threshold.length ? params.threshold[0] : 0.003;
    const n = input[0].length;
    for (let c = 0; c < output.length; c++) {
      const src = input[c] || input[0];
      const out = output[c];
      for (let i = 0; i < n; i++) {
        let peak = 0;
        for (let k = 0; k < input.length; k++) {
          const v = Math.abs(input[k][i]);
          if (v > peak) peak = v;
        }
        const coef = peak > this.env ? this.atk : this.rel;
        this.env += (peak - this.env) * coef;
        const target = this.env < th ? 0.12 : 1;
        this.gain += (target - this.gain) * this.sm;
        out[i] = src[i] * this.gain;
      }
    }
    return true;
  }
}
registerProcessor('enp-gate', ENPGate);
`;
  let gateURL = null;
  function gateModuleURL() {
    if (!gateURL) gateURL = URL.createObjectURL(new Blob([GATE_SRC], { type: 'application/javascript' }));
    return gateURL;
  }

  /* ---------------- engine ---------------- */
  class MixEngine {
    constructor() {
      this.ctx = null;
      this.worklet = false;
      this.buffers = { vocal: null, inst: null };
      this.meta = { vocal: null, inst: null };
      this.nodes = null;
      this.sources = [];
      this.playing = false;
      this.startAt = 0;
      this.offsetSec = 0;
      this.duration = 0;
      this._irKey = '';
      this._irTimer = 0;
    }

    async ensureCtx() {
      if (!this.ctx) {
        const AC = window.AudioContext || window.webkitAudioContext;
        this.ctx = new AC({ latencyHint: 'interactive', sampleRate: 48000 });
        try {
          await this.ctx.audioWorklet.addModule(gateModuleURL());
          this.worklet = true;
        } catch (e) { this.worklet = false; }
      }
      if (this.ctx.state === 'suspended') { try { await this.ctx.resume(); } catch (e) {} }
      return this.ctx;
    }

    hasSource(kind) { return !!this.buffers[kind]; }
    ready() { return !!(this.buffers.vocal || this.buffers.inst); }

    setBuffer(kind, buffer, name) {
      this.buffers[kind] = buffer || null;
      this.meta[kind] = name || null;
      if (!buffer) this.stop();
    }

    totalDuration(offsetMs) {
      const v = this.buffers.vocal ? this.buffers.vocal.duration : 0;
      const i = this.buffers.inst ? this.buffers.inst.duration : 0;
      const off = (offsetMs === undefined ? 0 : offsetMs) / 1000;
      return Math.max(v + Math.max(0, off), i + Math.max(0, -off));
    }

    /* build the identical graph for live ctx or OfflineAudioContext */
    _build(ctx, params, buffers, destination) {
      const N = {};
      const master = ctx.createGain();
      master.gain.value = 1;
      N.master = master;

      let out = master;
      if (params.comp.limiter) {
        const lim = ctx.createDynamicsCompressor();
        lim.threshold.value = -1.6;
        lim.knee.value = 0.5;
        lim.ratio.value = 20;
        lim.attack.value = 0.001;
        lim.release.value = 0.06;
        master.connect(lim);
        out = lim;
        N.limiter = lim;
      }
      out.connect(destination);

      /* --- vocal chain --- */
      if (buffers.vocal) {
        const vsrc = ctx.createBufferSource();
        vsrc.buffer = buffers.vocal;
        N.vsrc = vsrc;
        let tail = vsrc;

        if (params.clarity.on) {
          const hp = ctx.createBiquadFilter();
          hp.type = 'highpass';
          hp.frequency.value = util.clamp(params.clarity.lowcut, 20, 400);
          hp.Q.value = 0.707;
          tail.connect(hp); tail = hp; N.hp = hp;

          if (this.worklet) {
            try {
              const gnode = new AudioWorkletNode(ctx, 'enp-gate', {
                numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2],
                channelCount: 2, channelCountMode: 'explicit',
                processorOptions: { threshold: util.dbToGain(params.clarity.gate) }
              });
              tail.connect(gnode); tail = gnode; N.gate = gnode;
            } catch (e) { /* gate optional */ }
          }
        }

        if (params.eq.on) {
          const mk = (type, freq, gain, q) => {
            const f = ctx.createBiquadFilter();
            f.type = type; f.frequency.value = freq;
            if (gain !== null) f.gain.value = gain;
            if (q) f.Q.value = q;
            tail.connect(f); tail = f;
            return f;
          };
          N.eqLow = mk('lowshelf', 120, params.eq.low);
          N.eqMud = mk('peaking', 350, params.eq.mud, 1.0);
          N.eqPres = mk('peaking', 3200, params.eq.presence, 1.1);
          N.eqAir = mk('highshelf', 10000, params.eq.air);
        }

        if (params.comp.on) {
          const comp = ctx.createDynamicsCompressor();
          const amt = util.clamp(params.comp.amount, 0, 100) / 100;
          comp.threshold.value = -8 - amt * 22;
          comp.knee.value = 8 + (1 - amt) * 12;
          comp.ratio.value = 1.6 + amt * 7;
          comp.attack.value = 0.004 + (1 - amt) * 0.02;
          comp.release.value = 0.14 + (1 - amt) * 0.2;
          tail.connect(comp); tail = comp; N.comp = comp;
        }

        const makeup = ctx.createGain();
        makeup.gain.value = util.dbToGain(params.comp.makeup || 0);
        tail.connect(makeup); tail = makeup; N.makeup = makeup;

        /* reverb send */
        const dry = ctx.createGain();
        const wet = ctx.createGain();
        const conv = ctx.createConvolver();
        conv.normalize = true;
        conv.buffer = makeIR(ctx, params.space);
        const mix = params.space.on ? util.clamp(params.space.mix, 0, 100) / 100 : 0;
        dry.gain.value = 1 - mix * 0.30;
        wet.gain.value = mix * 1.05;
        tail.connect(dry);
        tail.connect(conv);
        conv.connect(wet);
        N.dry = dry; N.wet = wet; N.conv = conv;
        N.eqTail = tail;

        const vocalBus = ctx.createGain();
        dry.connect(vocalBus);
        wet.connect(vocalBus);
        N.vocalBus = vocalBus;

        const vgain = ctx.createGain();
        vgain.gain.value = util.dbToGain(params.vocalGain || 0);
        vocalBus.connect(vgain);
        vgain.connect(master);
        N.vgain = vgain;
      }

      /* --- instrumental --- */
      if (buffers.inst) {
        const isrc = ctx.createBufferSource();
        isrc.buffer = buffers.inst;
        N.isrc = isrc;
        const igain = ctx.createGain();
        igain.gain.value = util.dbToGain(params.instGain || 0);
        isrc.connect(igain);
        igain.connect(master);
        N.igain = igain;
      }
      return N;
    }

    _startSources(ctx, N, offsetMs) {
      const off = (offsetMs || 0) / 1000;
      const t0 = ctx.currentTime + 0.12;
      if (N.vsrc) {
        if (off >= 0) N.vsrc.start(t0 + off, 0);
        else N.vsrc.start(t0, -off);
      }
      if (N.isrc) {
        if (off > 0) N.isrc.start(t0, 0);
        else N.isrc.start(t0 + (-off), 0);
      }
      return t0;
    }

    async play(params) {
      await this.ensureCtx();
      this.stop();
      const ctx = this.ctx;
      const N = this._build(ctx, params, this.buffers, ctx.destination);
      this.nodes = N;
      this.duration = this.totalDuration(params.offset);
      this.startAt = this._startSources(ctx, N, params.offset);
      this.playing = true;
      return { start: this.startAt, duration: this.duration };
    }

    _endSoon() {
      // vocal usually ends before MR tail; app poll decides final stop
    }

    stop() {
      if (this.nodes) {
        ['vsrc', 'isrc'].forEach(k => {
          try { this.nodes[k] && this.nodes[k].stop(); } catch (e) {}
        });
      }
      this.sources = [];
      this.playing = false;
      this.nodes = null;
    }

    position() {
      if (!this.playing || !this.ctx) return 0;
      return Math.max(0, Math.min(this.duration, this.ctx.currentTime - this.startAt));
    }

    /* live parameter update (no rebuild) */
    update(params) {
      const N = this.nodes;
      if (!N) return;
      const t = this.ctx.currentTime;
      const set = (p, v) => { if (p) p.setTargetAtTime(v, t, 0.03); };
      if (N.hp) set(N.hp.frequency, util.clamp(params.clarity.lowcut, 20, 400));
      if (N.gate && N.gate.parameters.get('threshold')) {
        set(N.gate.parameters.get('threshold'), util.dbToGain(params.clarity.gate));
      }
      if (N.eqLow) set(N.eqLow.gain, params.eq.low);
      if (N.eqMud) set(N.eqMud.gain, params.eq.mud);
      if (N.eqPres) set(N.eqPres.gain, params.eq.presence);
      if (N.eqAir) set(N.eqAir.gain, params.eq.air);
      if (N.comp) {
        const amt = util.clamp(params.comp.amount, 0, 100) / 100;
        set(N.comp.threshold, -8 - amt * 22);
        set(N.comp.ratio, 1.6 + amt * 7);
      }
      if (N.makeup) set(N.makeup.gain, util.dbToGain(params.comp.makeup || 0));
      if (N.vgain) set(N.vgain.gain, util.dbToGain(params.vocalGain || 0));
      if (N.igain) set(N.igain.gain, util.dbToGain(params.instGain || 0));
      if (N.wet && N.dry) {
        const mix = params.space.on ? util.clamp(params.space.mix, 0, 100) / 100 : 0;
        set(N.dry.gain, 1 - mix * 0.30);
        set(N.wet.gain, mix * 1.05);
      }
      const key = params.space.mode + '|' + params.space.decay + '|' + params.space.predelay;
      if (key !== this._irKey && N.conv) {
        clearTimeout(this._irTimer);
        this._irTimer = setTimeout(() => {
          if (!this.nodes || !this.nodes.conv) return;
          try { this.nodes.conv.buffer = makeIR(this.ctx, params.space); this._irKey = key; } catch (e) {}
        }, 140);
      }
    }

    async render(params, opts) {
      const o = opts || {};
      const sr = o.sampleRate || 48000;
      const offsetSec = (params.offset || 0) / 1000;
      const body = this.totalDuration(params.offset);
      const tail = params.space.on
        ? util.clamp(params.space.decay, 0.3, 10) * 0.85 + util.clamp(params.space.predelay, 0, 200) / 1000
        : 0;
      const duration = Math.max(0.2, body + tail + 0.12);
      const frames = Math.ceil(duration * sr);
      const off = new OfflineAudioContext(2, frames, sr);
      if (this.worklet) {
        try { await off.audioWorklet.addModule(gateModuleURL()); } catch (e) {}
      }
      const N = this._build(off, params, this.buffers, off.destination);
      if (N.vsrc) {
        if (offsetSec >= 0) N.vsrc.start(0.02 + offsetSec, 0);
        else N.vsrc.start(0.02, -offsetSec);
      }
      if (N.isrc) {
        if (offsetSec > 0) N.isrc.start(0.02, 0);
        else N.isrc.start(0.02 + (-offsetSec), 0);
      }
      const rendered = await off.startRendering();

      // peak normalise to target
      const target = util.dbToGain(o.targetPeak === undefined ? -1 : o.targetPeak);
      let peak = 0;
      for (let ch = 0; ch < rendered.numberOfChannels; ch++) {
        const d = rendered.getChannelData(ch);
        for (let i = 0; i < d.length; i++) {
          const v = d[i] < 0 ? -d[i] : d[i];
          if (v > peak) peak = v;
        }
      }
      if (peak > 0) {
        const g = target / peak;
        for (let ch = 0; ch < rendered.numberOfChannels; ch++) {
          const d = rendered.getChannelData(ch);
          for (let i = 0; i < d.length; i++) d[i] *= g;
        }
      }
      return rendered;
    }
  }

  /* ---------------- WAV encoding ---------------- */
  function encodeWAV16(buffer) {
    const ch = Math.min(2, buffer.numberOfChannels);
    const sr = buffer.sampleRate;
    const len = buffer.length;
    const blockAlign = ch * 2;
    const dataSize = len * blockAlign;
    const ab = new ArrayBuffer(44 + dataSize);
    const dv = new DataView(ab);
    const str = (o, s) => { for (let i = 0; i < s.length; i++) dv.setUint8(o + i, s.charCodeAt(i)); };
    str(0, 'RIFF'); dv.setUint32(4, 36 + dataSize, true); str(8, 'WAVE');
    str(12, 'fmt '); dv.setUint32(16, 16, true); dv.setUint16(20, 1, true);
    dv.setUint16(22, ch, true); dv.setUint32(24, sr, true);
    dv.setUint32(28, sr * blockAlign, true); dv.setUint16(32, blockAlign, true);
    dv.setUint16(34, 16, true);
    str(36, 'data'); dv.setUint32(40, dataSize, true);
    const chans = [];
    for (let c = 0; c < ch; c++) chans.push(buffer.getChannelData(c));
    let o = 44;
    for (let i = 0; i < len; i++) {
      for (let c = 0; c < ch; c++) {
        let s = chans[c][i];
        s = s > 1 ? 1 : s < -1 ? -1 : s;
        dv.setInt16(o, Math.round(s * 32767), true);
        o += 2;
      }
    }
    return new Blob([ab], { type: 'audio/wav' });
  }
  // 24-bit little-endian writer (three bytes)
  function encodeWAV24(buffer) {
    const ch = Math.min(2, buffer.numberOfChannels);
    const sr = buffer.sampleRate;
    const len = buffer.length;
    const blockAlign = ch * 3;
    const dataSize = len * blockAlign;
    const ab = new ArrayBuffer(44 + dataSize);
    const dv = new DataView(ab);
    const str = (o, s) => { for (let i = 0; i < s.length; i++) dv.setUint8(o + i, s.charCodeAt(i)); };
    str(0, 'RIFF'); dv.setUint32(4, 36 + dataSize, true); str(8, 'WAVE');
    str(12, 'fmt '); dv.setUint32(16, 16, true); dv.setUint16(20, 1, true);
    dv.setUint16(22, ch, true); dv.setUint32(24, sr, true);
    dv.setUint32(28, sr * blockAlign, true); dv.setUint16(32, blockAlign, true);
    dv.setUint16(34, 24, true);
    str(36, 'data'); dv.setUint32(40, dataSize, true);
    const chans = [];
    for (let c = 0; c < ch; c++) chans.push(buffer.getChannelData(c));
    let o = 44;
    for (let i = 0; i < len; i++) {
      for (let c = 0; c < ch; c++) {
        let s = chans[c][i];
        s = s > 1 ? 1 : s < -1 ? -1 : s;
        let v = Math.round(s * 8388607);
        if (v < 0) v += 0x1000000;
        dv.setUint8(o, v & 0xFF);
        dv.setUint8(o + 1, (v >> 8) & 0xFF);
        dv.setUint8(o + 2, (v >> 16) & 0xFF);
        o += 3;
      }
    }
    return new Blob([ab], { type: 'audio/wav' });
  }

  /* ---------------- analysis (FFT) ---------------- */
  function fft(re, im) {
    const n = re.length;
    for (let i = 1, j = 0; i < n; i++) {
      let bit = n >> 1;
      for (; j & bit; bit >>= 1) j ^= bit;
      j ^= bit;
      if (i < j) {
        let t = re[i]; re[i] = re[j]; re[j] = t;
        t = im[i]; im[i] = im[j]; im[j] = t;
      }
    }
    for (let size = 2; size <= n; size <<= 1) {
      const half = size >> 1;
      const ang = (-2 * Math.PI) / size;
      for (let i = 0; i < n; i += size) {
        for (let j = 0; j < half; j++) {
          const wr = Math.cos(ang * j), wi = Math.sin(ang * j);
          const ur = re[i + j], ui = im[i + j];
          const vr = re[i + j + half] * wr - im[i + j + half] * wi;
          const vi = re[i + j + half] * wi + im[i + j + half] * wr;
          re[i + j] = ur + vr; im[i + j] = ui + vi;
          re[i + j + half] = ur - vr; im[i + j + half] = ui - vi;
        }
      }
    }
  }

  function analyzeBuffer(buffer) {
    const sr = buffer.sampleRate;
    const ch0 = buffer.getChannelData(0);
    const ch1 = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : null;
    const total = buffer.length;
    const mono = new Float32Array(total);
    let sumSq = 0, peak = 0;
    for (let i = 0; i < total; i++) {
      const v = ch1 ? (ch0[i] + ch1[i]) * 0.5 : ch0[i];
      mono[i] = v;
      sumSq += v * v;
      const a = v < 0 ? -v : v;
      if (a > peak) peak = a;
    }
    const rms = Math.sqrt(sumSq / Math.max(1, total));
    const crest = peak > 0 ? 20 * Math.log10(peak / Math.max(rms, 1e-9)) : 0;

    const N = 4096;
    const windows = Math.min(28, Math.max(4, Math.floor(total / N)));
    const re = new Float32Array(N), im = new Float32Array(N);
    const bandSum = { low: 0, lowmid: 0, mid: 0, highmid: 0, high: 0 };
    let centroidNum = 0, centroidDen = 0, flatLog = 0, flatLin = 0, mags = 0;
    const hann = new Float32Array(N);
    for (let i = 0; i < N; i++) hann[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (N - 1));

    for (let w = 0; w < windows; w++) {
      const start = Math.floor((w / windows) * Math.max(1, total - N));
      for (let i = 0; i < N; i++) {
        re[i] = mono[start + i] * hann[i];
        im[i] = 0;
      }
      fft(re, im);
      for (let k = 4; k < N / 2; k++) {
        const f = (k * sr) / N;
        if (f < 20) continue;
        const mag = Math.sqrt(re[k] * re[k] + im[k] * im[k]) / (N / 4);
        if (f < 250) bandSum.low += mag;
        else if (f < 600) bandSum.lowmid += mag;
        else if (f < 2500) bandSum.mid += mag;
        else if (f < 6000) bandSum.highmid += mag;
        else if (f < 16000) bandSum.high += mag;
        centroidNum += f * mag;
        centroidDen += mag;
        flatLog += Math.log(mag + 1e-9);
        flatLin += mag;
        mags++;
      }
    }
    const totalBand = bandSum.low + bandSum.lowmid + bandSum.mid + bandSum.highmid + bandSum.high || 1;
    const flatness = Math.exp(flatLog / Math.max(1, mags)) / (flatLin / Math.max(1, mags));
    return {
      rms, peakRms: peak, crest,
      centroid: centroidDen > 0 ? centroidNum / centroidDen : 0,
      bands: {
        low: bandSum.low / totalBand,
        lowmid: bandSum.lowmid / totalBand,
        mid: bandSum.mid / totalBand,
        highmid: bandSum.highmid / totalBand,
        high: bandSum.high / totalBand
      },
      flatness,
      duration: buffer.duration
    };
  }

  /* derive a mix setting from vocal + MR analysis */
  function autoMixParams(vocalA, mrA) {
    const vocalRmsDb = util.gainToDb(vocalA.rms);
    const mrRmsDb = util.gainToDb(mrA.rms);
    const vocalGain = util.clamp(mrRmsDb - vocalRmsDb + 2.5, -12, 12);

    const lowThick = mrA.bands.low + mrA.bands.lowmid * 0.5;
    const lowcut = lowThick > 0.34 ? 110 : lowThick > 0.24 ? 92 : 80;
    const mud = lowThick > 0.34 ? -3 : lowThick > 0.24 ? -1.5 : -0.5;

    const bright = mrA.centroid;
    let presence, air;
    if (bright > 2200) { presence = 1.5; air = 1; }
    else if (bright > 1300) { presence = 2.5; air = 1.5; }
    else { presence = 3.5; air = 2.5; }

    const amount = util.clamp(Math.round(28 + vocalA.crest * 3.2), 25, 75);
    const makeup = util.clamp(util.round(-vocalGain * 0.25, 0.5), -2, 4);

    // MR density/crest decides the space
    const dense = mrA.crest < 11;
    let mode, mixPct, decay, predelay;
    if (dense) { mode = 'plate'; mixPct = 11; decay = 1.7; predelay = 18; }
    else if (bright > 2100) { mode = 'plate'; mixPct = 15; decay = 2.2; predelay = 22; }
    else if (mrA.bands.high > 0.16) { mode = 'hall'; mixPct = 18; decay = 2.8; predelay = 30; }
    else { mode = 'ambient'; mixPct = 21; decay = 3.6; predelay = 38; }

    const instGain = 0;
    return {
      vocalGain, instGain,
      clarity: { lowcut, gate: -55 },
      eq: { low: lowThick > 0.30 ? -1.5 : 0.5, mud, presence, air },
      comp: { amount, makeup },
      space: { mode, mix: mixPct, decay, predelay },
      report: {
        vocalRmsDb, mrRmsDb, lowcut, mud, presence, air, amount, mode, mix: mixPct, decay, predelay,
        centroid: bright, crest: mrA.crest
      }
    };
  }

  ENP.REVERB_MODES = REVERB_MODES;
  ENP.makeIR = makeIR;
  ENP.MixEngine = MixEngine;
  ENP.encodeWAV24 = encodeWAV24;
  ENP.encodeWAV16 = encodeWAV16;
  ENP.analyzeBuffer = analyzeBuffer;
  ENP.autoMixParams = autoMixParams;
})();
