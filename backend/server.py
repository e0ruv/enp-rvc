#!/usr/bin/env python3
"""
ENP RVC backend — real open-source engines for the ENP RVC web studio.

Engines
  separation : audio-separator  (Mel-Band / BS RoFormer, Demucs v4, UVR de-reverb)
  RVC        : Applio (RVC v2)  — preprocess / extract / train / index / infer CLI
  mastering  : librosa (key detection) + pyworld (autotune) + noisereduce + scipy DSP
               (EQ, compressor, generated-IR reverb, lookahead limiter)

Run
  pip install -r requirements.txt
  python server.py --port 8000
"""
from __future__ import annotations

import argparse
import contextlib
import importlib.util
import json
import logging
import math
import os
import re
import shutil
import subprocess
import sys
import threading
import time
import traceback
import uuid
import zipfile
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import numpy as np
from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse

# ----------------------------------------------------------------------------
# paths / config
# ----------------------------------------------------------------------------
BASE_DIR = Path(__file__).resolve().parent
WORK_DIR = Path(os.environ.get("ENP_RVC_WORK", str(BASE_DIR / "work")))
JOBS_DIR = WORK_DIR / "jobs"
UPLOADS_DIR = WORK_DIR / "uploads"
MODEL_CACHE = WORK_DIR / "models" / "separator"
MODELS_DIR = WORK_DIR / "models" / "trained"
APPLIO_DIR = Path(os.environ.get("ENP_RVC_APPLIO", str(BASE_DIR / "Applio")))
APPLIO_LOGS = Path(os.environ.get("APPLIO_LOGS_DIR", str(APPLIO_DIR / "logs")))
PYTHON = sys.executable
for d in (WORK_DIR, JOBS_DIR, UPLOADS_DIR, MODEL_CACHE, MODELS_DIR):
    d.mkdir(parents=True, exist_ok=True)

AUDIO_EXT = {".wav", ".mp3", ".flac", ".m4a", ".ogg", ".aac", ".aiff", ".opus", ".wma"}

VOCAL_MODELS = {
    "vocals_mel_band_roformer.ckpt",
    "mel_band_roformer_vocals_fv4_gabox.ckpt",
    "bs_roformer_vocals_revive_v2_unwa.ckpt",
    "model_bs_roformer_ep_317_sdr_12.9755.ckpt",
    "bs_roformer_vocals_resurrection_unwa.ckpt",
    "htdemucs_ft.yaml",
}
DEREVERB_MODELS = {
    "dereverb-echo_mel_band_roformer_sdr_13.4843_v2.ckpt",
    "dereverb_mel_band_roformer_anvuew_sdr_19.1729.ckpt",
    "UVR-De-Reverb-aufr33-jarredou.pth",
}

FLAT_MODEL = "vocals_mel_band_roformer.ckpt"

# ----------------------------------------------------------------------------
# jobs
# ----------------------------------------------------------------------------


@dataclass
class Job:
    id: str
    kind: str
    status: str = "queued"
    progress: float = 0.0
    stage: str = "대기"
    log: str = ""
    result: Optional[Dict[str, Any]] = None
    error: Optional[str] = None
    created: float = field(default_factory=time.time)
    updated: float = field(default_factory=time.time)
    dir: Path = field(default=None)  # type: ignore
    lock: threading.Lock = field(default_factory=threading.Lock)

    def snapshot(self) -> Dict[str, Any]:
        with self.lock:
            return {
                "id": self.id,
                "kind": self.kind,
                "status": self.status,
                "progress": round(self.progress, 1),
                "stage": self.stage,
                "log": self.log,
                "result": self.result,
                "error": self.error,
                "created": self.created,
                "updated": self.updated,
            }


JOBS: Dict[str, Job] = {}
JOBS_LOCK = threading.Lock()


def job_log(job: Job, message: str, progress: Optional[float] = None, stage: Optional[str] = None) -> None:
    message = str(message).strip()
    if not message and progress is None and stage is None:
        return
    with job.lock:
        if message:
            stamp = time.strftime("%H:%M:%S")
            job.log = (job.log + f"\n[{stamp}] {message}")[-20000:]
        if progress is not None:
            job.progress = max(job.progress, min(99.5, float(progress)))
        if stage:
            job.stage = stage
        job.updated = time.time()
    if message:
        print(f"[{job.id}/{job.kind}] {message}", flush=True)


@contextlib.contextmanager
def capture_logs(job: Job, logger_name: str = ""):
    """Pipe the engine's own logging into the job log (per-thread filter)."""
    tid = threading.get_ident()
    root = logging.getLogger(logger_name or None)
    old_level = root.level
    handler = logging.Handler()

    def emit(record):
        if record.thread == tid:
            try:
                job_log(job, record.getMessage())
            except Exception:
                pass

    handler.emit = emit  # type: ignore
    root.addHandler(handler)
    root.setLevel(logging.INFO)
    try:
        yield
    finally:
        root.removeHandler(handler)
        root.setLevel(old_level)


def start_job(kind: str, fn) -> Job:
    job = Job(id=uuid.uuid4().hex[:12], kind=kind)
    job.dir = JOBS_DIR / job.id
    job.dir.mkdir(parents=True, exist_ok=True)
    with JOBS_LOCK:
        JOBS[job.id] = job

    def runner():
        job.status = "running"
        job.stage = "시작"
        job.progress = 1
        try:
            fn(job)
            job.status = "done"
            job.progress = 100
            job.stage = "완료"
            job_log(job, "작업 완료", 100, "완료")
        except Exception as exc:  # noqa: BLE001
            job.status = "error"
            job.stage = "오류"
            job.error = f"{type(exc).__name__}: {exc}"
            job_log(job, "오류: " + str(exc))
            job_log(job, traceback.format_exc()[-3000:])
            print(traceback.format_exc(), flush=True)
        finally:
            job.updated = time.time()

    threading.Thread(target=runner, daemon=True, name=f"job-{job.id}").start()
    return job


def cleanup_jobs(max_age_hours: float = 8.0) -> None:
    cutoff = time.time() - max_age_hours * 3600
    with JOBS_LOCK:
        for jid, job in list(JOBS.items()):
            if job.updated < cutoff and job.status in ("done", "error"):
                shutil.rmtree(job.dir, ignore_errors=True)
                JOBS.pop(jid, None)


# ----------------------------------------------------------------------------
# small helpers
# ----------------------------------------------------------------------------


def upload_path(name: str) -> Path:
    return UPLOADS_DIR / name


def cleanup_uploads(max_age_hours: float = 24.0) -> None:
    cutoff = time.time() - max_age_hours * 3600
    for p in UPLOADS_DIR.glob("*"):
        try:
            if p.is_file() and p.stat().st_mtime < cutoff:
                p.unlink(missing_ok=True)
        except Exception:
            pass


def save_upload(upload: UploadFile, dest: Path) -> Path:
    dest.parent.mkdir(parents=True, exist_ok=True)
    with dest.open("wb") as fh:
        shutil.copyfileobj(upload.file, fh, length=1024 * 1024)
    upload.file.close()
    return dest


def safe_extract_zip(zip_path: Path, dest: Path) -> int:
    count = 0
    dest.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(zip_path) as zf:
        for info in zf.infolist():
            name = info.filename
            if name.startswith("/") or ".." in Path(name).parts:
                continue
            target = dest / name
            if info.is_dir():
                target.mkdir(parents=True, exist_ok=True)
                continue
            target.parent.mkdir(parents=True, exist_ok=True)
            with zf.open(info) as src, target.open("wb") as out:
                shutil.copyfileobj(src, out)
            count += 1
    return count


def find_audio(root: Path) -> List[Path]:
    return sorted([p for p in root.rglob("*") if p.is_file() and p.suffix.lower() in AUDIO_EXT])


def ffprobe_duration(path: Path) -> float:
    try:
        out = subprocess.run(
            ["ffprobe", "-v", "error", "-show_entries", "format=duration",
             "-of", "default=nw=1:nk=1", str(path)],
            capture_output=True, text=True, timeout=60,
        )
        return float(out.stdout.strip())
    except Exception:
        return 0.0


def which(cmd: str) -> Optional[str]:
    return shutil.which(cmd)


def module_available(name: str) -> bool:
    try:
        return importlib.util.find_spec(name) is not None
    except Exception:
        return False


def pkg_version(name: str) -> Optional[str]:
    try:
        from importlib.metadata import version
        return version(name)
    except Exception:
        return None


_DEVICE_CACHE: Optional[str] = None


def device_name() -> str:
    global _DEVICE_CACHE
    if _DEVICE_CACHE:
        return _DEVICE_CACHE
    try:
        import torch  # type: ignore
        if torch.cuda.is_available():
            _DEVICE_CACHE = "cuda:0 · " + torch.cuda.get_device_name(0)
            return _DEVICE_CACHE
        if getattr(torch.backends, "mps", None) and torch.backends.mps.is_available():
            _DEVICE_CACHE = "mps"
            return _DEVICE_CACHE
        _DEVICE_CACHE = "cpu"
        return "cpu"
    except Exception:
        _DEVICE_CACHE = "cpu"
        return "cpu"


# ----------------------------------------------------------------------------
# separation
# ----------------------------------------------------------------------------


def _stem_label(path: str) -> str:
    m = re.search(r"\(([^)]+)\)", Path(path).stem)
    return (m.group(1) if m else "").strip()


def _pick(files: List[str], prefers: List[str], avoids: Tuple[str, ...] = ()) -> Optional[str]:
    lowered = [(f, _stem_label(f).lower()) for f in files]
    for token in prefers:
        for path, label in lowered:
            if token in label and not any(a in label for a in avoids):
                return path
    for path, label in lowered:
        if not any(a in label for a in avoids):
            return path
    return files[0] if files else None


def _resolve_outputs(files: List[str], outdir: Path) -> List[str]:
    """audio-separator may return bare filenames; resolve them against its output dir."""
    resolved: List[str] = []
    for f in files:
        p = Path(str(f))
        if not p.is_absolute():
            cand = outdir / p.name
            if cand.exists():
                p = cand
            else:
                hits = list(outdir.rglob(p.name))
                if hits:
                    p = hits[0]
        if p.exists():
            resolved.append(str(p))
    return resolved or [str(f) for f in files]


def _mix_stems(paths: List[Path], out: Path) -> Path:
    """Sum non-vocal Demucs stems into a stereo instrumental with ffmpeg."""
    if len(paths) == 1:
        shutil.copy2(paths[0], out)
        return out
    inputs: List[str] = []
    for p in paths:
        inputs += ["-i", str(p)]
    filt = "".join(f"[{i}:a]" for i in range(len(paths)))
    filt += f"amix=inputs={len(paths)}:normalize=0:dropout_transition=0[out]"
    cmd = ["ffmpeg", "-y", "-v", "error", *inputs, "-filter_complex", filt, "-map", "[out]",
           "-c:a", "pcm_s24le", str(out)]
    subprocess.run(cmd, check=True, capture_output=True, timeout=900)
    return out


def do_separate(job: Job, src: Path, model: str, dereverb: str, sample_rate: int) -> None:
    if model not in VOCAL_MODELS:
        raise ValueError(f"지원하지 않는 분리 모델입니다: {model}")
    if dereverb and dereverb not in DEREVERB_MODELS:
        raise ValueError(f"지원하지 않는 에코 제거 모델입니다: {dereverb}")

    try:
        from audio_separator.separator import Separator  # type: ignore
    except Exception as exc:
        raise RuntimeError(
            "audio-separator가 설치되지 않았습니다. `pip install \"audio-separator[gpu]\"` 후 다시 실행하세요."
        ) from exc

    outdir = job.dir / "separate"
    outdir.mkdir(parents=True, exist_ok=True)
    job_log(job, f"분리 모델: {model} · SR {sample_rate}", 4, "모델 준비")

    t0 = time.time()
    with capture_logs(job, "audio_separator"):
        sep = Separator(
            model_file_dir=str(MODEL_CACHE),
            output_dir=str(outdir),
            output_format="WAV",
            sample_rate=int(sample_rate),
        )
        sep.load_model(model_filename=model)
        job_log(job, "모델 준비 완료 · 분리를 시작합니다", 12, "분리 중")
        files = sep.separate(str(src))
    files = _resolve_outputs(files, outdir)
    job_log(job, f"1차 분리 완료 ({len(files)}개 스템, {time.time() - t0:.0f}s)", 55)
    if not files:
        raise RuntimeError("분리 결과가 없습니다.")

    stems = {"Vocals": [], "Instrumental": []}
    for f in files:
        label = _stem_label(f).lower()
        if "vocal" in label and "instrument" not in label and "karaoke" not in label:
            stems["Vocals"].append(f)
        else:
            stems["Instrumental"].append(f)

    vocal_path = Path(_pick(stems["Vocals"], ["vocal"]) or files[0])
    inst_labels = {_stem_label(f).lower() for f in stems["Instrumental"]}
    if inst_labels & {"drums", "bass", "guitar", "piano"}:
        # Demucs multi-stem: sum every non-vocal stem into one instrumental
        inst_paths = [Path(f) for f in stems["Instrumental"]]
        job_log(job, "Demucs 스템 합치기: " + ", ".join(_stem_label(f) for f in stems["Instrumental"]), 60)
        inst_path = _mix_stems(inst_paths, job.dir / "instrumental_raw.wav")
    elif stems["Instrumental"]:
        inst_path = Path(_pick(stems["Instrumental"], ["instrumental", "other", "inst"]))
    else:
        inst_path = Path(files[-1])

    job_log(job, f"보컬 스템: {vocal_path.name}", 62)
    job_log(job, f"MR 스템: {inst_path.name}", 66)

    # --- optional echo / reverb removal on the vocal ---
    if dereverb:
        job_log(job, f"에코·리버브 제거: {dereverb}", 70, "디리버브")
        ddir = job.dir / "dereverb"
        ddir.mkdir(exist_ok=True)
        t1 = time.time()
        try:
            with capture_logs(job, "audio_separator"):
                dsep = Separator(
                    model_file_dir=str(MODEL_CACHE),
                    output_dir=str(ddir),
                    output_format="WAV",
                    sample_rate=int(sample_rate),
                )
                dsep.load_model(model_filename=dereverb)
                dfiles = _resolve_outputs(dsep.separate(str(vocal_path)), ddir)
            dry = None
            for f in dfiles:
                label = _stem_label(f).lower()
                if "dry" in label and "no dry" not in label:
                    dry = f
                    break
            if dry is None:
                dry = _pick(dfiles, ["vocal", "dry"], avoids=("no dry", "wet"))
            if dry and Path(dry).exists():
                vocal_path = Path(dry)
                job_log(job, f"드라이 보컬: {vocal_path.name} ({time.time() - t1:.0f}s)", 84)
            else:
                job_log(job, "디리버브 결과가 비어 있어 원본 보컬을 사용합니다.")
        except Exception as exc:
            job_log(job, f"디리버브를 건너뜁니다 ({type(exc).__name__}: {exc}). 원본 보컬로 계속합니다.")

    vocals_out = job.dir / "vocals.wav"
    inst_out = job.dir / "instrumental.wav"
    shutil.copy2(vocal_path, vocals_out)
    shutil.copy2(inst_path, inst_out)

    elapsed = time.time() - t0
    job.result = {
        "vocals": f"/download/{job.id}/vocals.wav",
        "instrumental": f"/download/{job.id}/instrumental.wav",
        "vocals_name": f"{src.stem}_vocals.wav",
        "instrumental_name": f"{src.stem}_mr.wav",
        "elapsed": round(elapsed, 1),
        "model": model,
        "dereverb": dereverb or None,
        "sample_rate": sample_rate,
    }
    job_log(job, f"완료 · 보컬 {vocals_out.stat().st_size // 1024} KB / MR {inst_out.stat().st_size // 1024} KB", 99, "완료")


# ----------------------------------------------------------------------------
# Applio (RVC v2) driven through its real CLI
# ----------------------------------------------------------------------------


def applio_ready() -> bool:
    return (APPLIO_DIR / "core.py").exists()


def require_applio() -> None:
    if not applio_ready():
        raise RuntimeError(
            f"Applio를 찾을 수 없습니다: {APPLIO_DIR}\n"
            "코랩 노트북의 설치 셀을 실행하거나, "
            "`git clone https://github.com/IAHispano/Applio.git backend/Applio` 후 다시 시도하세요."
        )


def _run_stream(job: Job, cmd: List[str], stage: str, p0: float, p1: float,
                timeout: Optional[float] = None) -> int:
    job_log(job, "$ " + " ".join(cmd[1:]), p0, stage)
    env = os.environ.copy()
    env["PYTHONUNBUFFERED"] = "1"
    proc = subprocess.Popen(
        cmd, cwd=str(APPLIO_DIR), stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
        bufsize=0, env=env,
    )
    started = time.time()
    buf = b""
    last_push = 0.0
    lines_seen = 0
    while True:
        chunk = proc.stdout.read(1024) if proc.stdout else b""
        if chunk:
            buf += chunk
            parts = re.split(rb"[\r\n]", buf)
            buf = parts[-1]
            for raw in parts[:-1]:
                text = raw.decode("utf-8", "replace").strip()
                if not text:
                    continue
                lines_seen += 1
                job_log(job, text)
                now = time.time()
                if now - last_push > 1.2:
                    frac = min(0.92, lines_seen / 260.0)
                    job_log(job, "", p0 + (p1 - p0) * frac)
                    last_push = now
                if timeout and now - started > timeout:
                    proc.kill()
                    raise TimeoutError(f"{stage} 단계가 {int(timeout)}초를 넘었습니다.")
        elif proc.poll() is not None:
            break
        else:
            time.sleep(0.05)
    if buf:
        text = buf.decode("utf-8", "replace").strip()
        if text:
            job_log(job, text)
    code = proc.wait()
    job_log(job, f"{stage} 종료 코드 {code} · {time.time() - started:.0f}s", p1)
    return code


def _count_checkpoints(model_name: str) -> int:
    root = APPLIO_LOGS / model_name
    if not root.exists():
        return 0
    return len(list(root.rglob("G_*.pth")))


def do_train(job: Job, uploads: List[UploadFile], model_name: str, sample_rate: int,
             epochs: int, vocoder: str, f0_method: str, batch_size: int) -> None:
    require_applio()

    if vocoder == "RefineGAN" and sample_rate not in (24000, 32000):
        raise ValueError("Applio의 RefineGAN 사전학습은 24k/32k만 제공됩니다. 48k는 HiFi-GAN을 선택하세요.")

    ds_root = job.dir / "dataset"
    ds_root.mkdir(parents=True, exist_ok=True)
    total_bytes = 0
    for up in uploads:
        name = Path(up.filename or "upload").name
        dest = ds_root / name
        save_upload(up, dest)
        total_bytes += dest.stat().st_size
        if dest.suffix.lower() == ".zip":
            n = safe_extract_zip(dest, ds_root / (dest.stem + "_unzipped"))
            job_log(job, f"압축 해제: {name} → {n}개 파일", 4)
            dest.unlink(missing_ok=True)

    audio = find_audio(ds_root)
    if not audio:
        raise ValueError("데이터셋에서 오디오 파일을 찾지 못했습니다.")

    durations = [ffprobe_duration(p) for p in audio[:400]]
    total_sec = sum(d for d in durations if d > 0)
    job_log(job, f"데이터셋: {len(audio)}개 파일 · 약 {total_sec / 60:.1f}분 · {total_bytes / 1048576:.1f} MB", 5)
    if total_sec and total_sec < 45:
        job_log(job, "경고: 학습 데이터가 45초 미만입니다. 10분 이상 권장합니다.")

    # clean previous experiment of the same name
    exp = APPLIO_LOGS / model_name
    if exp.exists():
        shutil.rmtree(exp, ignore_errors=True)

    cpu = max(1, min(8, (os.cpu_count() or 4)))
    stages = [
        ("전처리", ["preprocess", "--model-name", model_name, "--dataset-path", str(ds_root),
                    "--sample-rate", str(sample_rate), "--cpu-cores", str(cpu),
                    "--cut-preprocess", "Automatic"], 6, 20),
        ("피치·특징 추출", ["extract", "--model-name", model_name, "--sample-rate", str(sample_rate),
                          "--cpu-cores", str(cpu), "--gpu", "0", "--f0-method", f0_method,
                          "--embedder-model", "contentvec"], 20, 34),
        ("학습", ["train", "--model-name", model_name, "--sample-rate", str(sample_rate),
                  "--gpu", "0", "--batch-size", str(batch_size), "--save-every-epoch", "10",
                  "--total-epoch", str(epochs), "--vocoder", vocoder, "--index-algorithm", "Auto"], 34, 93),
    ]

    monitor_stop = threading.Event()

    def monitor():
        last = 0
        while not monitor_stop.wait(4):
            n = _count_checkpoints(model_name)
            if n > last:
                last = n
                pct = 34 + min(56, (n * 10 / max(1, epochs)) * 56)
                job_log(job, f"체크포인트 {n}개 · {min(epochs, n * 10)}/{epochs} epoch", pct, "학습 중")

    for stage, args, p0, p1 in stages:
        if stage == "학습":
            threading.Thread(target=monitor, daemon=True).start()
        code = _run_stream(job, [PYTHON, "core.py", *args], stage, p0, p1,
                           timeout=6 * 3600 if stage == "학습" else 1800)
        if stage == "학습":
            monitor_stop.set()
        if code != 0:
            raise RuntimeError(f"{stage} 단계가 실패했습니다 (종료 코드 {code}). 로그를 확인하세요.")

    pth = exp / f"{model_name}.pth"
    if not pth.exists():
        cands = sorted(exp.glob("*.pth"), key=lambda p: p.stat().st_mtime, reverse=True)
        cands = [c for c in cands if not re.match(r"^(G|D)_", c.name)]
        if not cands:
            raise RuntimeError("학습은 끝났지만 .pth 모델 파일을 찾지 못했습니다.")
        pth = cands[0]

    index = exp / f"{model_name}.index"
    if not index.exists():
        job_log(job, "인덱스가 없어 생성합니다", 94, "인덱스")
        _run_stream(job, [PYTHON, "core.py", "index", "--model-name", model_name,
                          "--index-algorithm", "Auto"], "인덱스", 94, 98, timeout=1800)
        if not index.exists():
            idxs = sorted(exp.glob("*.index"), key=lambda p: p.stat().st_mtime, reverse=True)
            index = idxs[0] if idxs else index

    out_dir = MODELS_DIR / model_name
    out_dir.mkdir(parents=True, exist_ok=True)
    shutil.copy2(pth, out_dir / f"{model_name}.pth")
    if index.exists():
        shutil.copy2(index, out_dir / f"{model_name}.index")
    meta = {
        "name": model_name,
        "sample_rate": sample_rate,
        "vocoder": vocoder,
        "f0_method": f0_method,
        "epochs": epochs,
        "batch_size": batch_size,
        "dataset_seconds": round(total_sec, 1),
        "created": time.time(),
    }
    (out_dir / "meta.json").write_text(json.dumps(meta, ensure_ascii=False, indent=2))

    job.result = {
        "model": model_info(model_name),
        "epochs": epochs,
        "sample_rate": sample_rate,
        "vocoder": vocoder,
    }
    job_log(job, f"모델 저장 완료: {model_name}.pth ({pth.stat().st_size / 1048576:.0f} MB)", 99, "완료")


def model_info(model_name: str) -> Dict[str, Any]:
    d = MODELS_DIR / model_name
    meta = {}
    try:
        meta = json.loads((d / "meta.json").read_text())
    except Exception:
        pass
    pth = d / f"{model_name}.pth"
    index = d / f"{model_name}.index"
    return {
        "id": model_name,
        "name": model_name,
        "pth": f"/model/{model_name}/pth" if pth.exists() else None,
        "index": f"/model/{model_name}/index" if index.exists() else None,
        "sample_rate": meta.get("sample_rate"),
        "vocoder": meta.get("vocoder"),
        "f0_method": meta.get("f0_method"),
        "epochs": meta.get("epochs"),
        "created": meta.get("created") or (pth.stat().st_mtime if pth.exists() else None),
        "size": pth.stat().st_size if pth.exists() else 0,
    }


def list_models() -> List[Dict[str, Any]]:
    out = []
    if MODELS_DIR.exists():
        for p in sorted(MODELS_DIR.iterdir(), key=lambda x: x.stat().st_mtime, reverse=True):
            if p.is_dir() and (p / f"{p.name}.pth").exists():
                out.append(model_info(p.name))
    return out


def do_convert(job: Job, src: Path, pth: Optional[Path], index: Optional[Path],
               model_id: str, pitch: int, f0_method: str, index_rate: float,
               protect: float, cleanup: str) -> None:
    require_applio()
    if pth is None:
        if not model_id:
            raise ValueError("목소리 모델(.pth)을 올리거나 학습된 모델을 선택하세요.")
        pth = MODELS_DIR / model_id / f"{model_id}.pth"
    if not pth.exists():
        raise FileNotFoundError(f"모델 파일이 없습니다: {pth}")
    if index is None and model_id:
        cand = MODELS_DIR / model_id / f"{model_id}.index"
        if cand.exists():
            index = cand

    out = job.dir / "ai_vocal.wav"
    cmd = [
        PYTHON, "core.py", "infer",
        "--input-path", str(src),
        "--output-path", str(out),
        "--pth-path", str(pth),
        "--index-path", str(index) if index else "",
        "--pitch", str(int(pitch)),
        "--f0-method", f0_method,
        "--index-rate", f"{index_rate:.2f}",
        "--protect", f"{protect:.2f}",
        "--volume-envelope", "1.0",
        "--embedder-model", "contentvec",
        "--export-format", "WAV",
        "--cleanup-mode", "light" if cleanup == "light" else "off",
    ]
    job_log(job, f"모델: {pth.name} · 피치 {pitch:+d} · {f0_method.upper()} · index {index_rate:.2f}", 8, "변환 준비")
    code = _run_stream(job, cmd, "변환", 12, 92, timeout=3600)
    if code != 0:
        raise RuntimeError(f"Applio 변환이 실패했습니다 (종료 코드 {code}).")

    if not out.exists():
        cands = sorted([p for p in job.dir.glob("*.wav") if p.name != "ai_vocal.wav"],
                       key=lambda p: p.stat().st_mtime, reverse=True)
        if not cands:
            raise RuntimeError("변환 결과 파일이 생성되지 않았습니다.")
        out = cands[0]
        final = job.dir / "ai_vocal.wav"
        shutil.move(str(out), final)
        out = final

    job.result = {
        "output": f"/download/{job.id}/{out.name}",
        "output_name": f"{src.stem}_ai_{pth.stem}.wav",
        "model": pth.stem,
        "pitch": pitch,
        "f0_method": f0_method,
    }
    job_log(job, f"변환 완료: {out.name} ({out.stat().st_size / 1024:.0f} KB)", 99, "완료")


# ----------------------------------------------------------------------------
# mastering DSP
# ----------------------------------------------------------------------------

SR_OUT = 48000

MAJOR = [0, 2, 4, 5, 7, 9, 11]
MINOR = [0, 2, 3, 5, 7, 8, 10]


def decode_audio(path: Path, sr: int = SR_OUT) -> np.ndarray:
    """Decode any input (mp3/m4a/flac/wav) to stereo float32 at sr."""
    if which("ffmpeg"):
        try:
            res = subprocess.run(
                ["ffmpeg", "-v", "error", "-nostdin", "-i", str(path), "-vn",
                 "-ac", "2", "-ar", str(sr), "-f", "f32le", "-"],
                capture_output=True, timeout=600,
            )
            if res.returncode == 0 and len(res.stdout) >= 8:
                arr = np.frombuffer(res.stdout, dtype=np.float32)
                if arr.size % 2:
                    arr = arr[:-1]
                return arr.reshape(-1, 2).astype(np.float32, copy=True)
        except Exception:
            pass
    import soundfile as sf  # type: ignore
    data, srr = sf.read(str(path), dtype="float32", always_2d=True)
    if data.shape[1] == 1:
        data = np.repeat(data, 2, axis=1)
    data = data[:, :2]
    if srr != sr:
        from scipy.signal import resample_poly
        g = math.gcd(int(srr), int(sr))
        data = resample_poly(data, sr // g, srr // g, axis=0).astype(np.float32)
    return data


def _biquad(kind: str, fs: float, f0: float, gain_db: float = 0.0, q: float = 0.707):
    f0 = float(min(max(f0, 10.0), fs * 0.49))
    A = 10 ** (gain_db / 40.0)
    w = 2 * math.pi * f0 / fs
    alpha = math.sin(w) / (2 * q)
    c = math.cos(w)
    if kind == "peak":
        b = [1 + alpha * A, -2 * c, 1 - alpha * A]
        a = [1 + alpha / A, -2 * c, 1 - alpha / A]
    elif kind == "lowshelf":
        sq = 2 * math.sqrt(A) * alpha
        b = [A * ((A + 1) - (A - 1) * c + sq),
             2 * A * ((A - 1) - (A + 1) * c),
             A * ((A + 1) - (A - 1) * c - sq)]
        a = [(A + 1) + (A - 1) * c + sq,
             -2 * ((A - 1) + (A + 1) * c),
             (A + 1) + (A - 1) * c - sq]
    elif kind == "highshelf":
        sq = 2 * math.sqrt(A) * alpha
        b = [A * ((A + 1) + (A - 1) * c + sq),
             -2 * A * ((A - 1) + (A + 1) * c),
             A * ((A + 1) + (A - 1) * c - sq)]
        a = [(A + 1) - (A - 1) * c + sq,
             2 * ((A - 1) - (A + 1) * c),
             (A + 1) - (A - 1) * c - sq]
    else:
        raise ValueError(kind)
    b = np.array(b) / a[0]
    a = np.array(a) / a[0]
    return b, a


def apply_biquad(x: np.ndarray, b, a) -> np.ndarray:
    from scipy.signal import lfilter
    return lfilter(b, a, x, axis=0).astype(np.float32)


def highpass(x: np.ndarray, sr: int, fc: float, order: int = 2) -> np.ndarray:
    from scipy.signal import butter, sosfilt
    fc = min(max(fc, 20.0), sr * 0.45)
    sos = butter(order, fc / (sr / 2), btype="highpass", output="sos")
    return sosfilt(sos, x, axis=0).astype(np.float32)


def noise_gate(x: np.ndarray, sr: int, threshold_db: float, floor: float = 0.12) -> np.ndarray:
    th = 10 ** (threshold_db / 20.0)
    env_in = np.abs(x).max(axis=1).astype(np.float32)
    from scipy.signal import lfilter
    a_att = math.exp(-1 / (0.002 * sr))
    a_rel = math.exp(-1 / (0.100 * sr))
    # max-follower approximation: two one-pole passes (fast attack, slow release)
    env = lfilter([1 - a_att], [1, -a_att], env_in)
    env = np.maximum(env, lfilter([1 - a_rel], [1, -a_rel], env_in))
    gain = np.where(env < th, floor, 1.0)
    gain = lfilter([1 - math.exp(-1 / (0.012 * sr))], [1, -(math.exp(-1 / (0.012 * sr)))], gain)
    return (x * gain[:, None]).astype(np.float32)


def compress_vocal(x: np.ndarray, sr: int, amount: float, makeup_db: float) -> np.ndarray:
    amount = float(min(max(amount, 0.0), 100.0)) / 100.0
    th_db = -8 - amount * 22
    ratio = 1.6 + amount * 7
    env_in = np.abs(x).max(axis=1).astype(np.float32)
    from scipy.signal import lfilter
    att = math.exp(-1 / ((0.004 + (1 - amount) * 0.02) * sr))
    rel = math.exp(-1 / ((0.14 + (1 - amount) * 0.2) * sr))
    env = lfilter([1 - att], [1, -att], env_in)
    env = np.maximum(env, lfilter([1 - rel], [1, -rel], env_in))
    env_db = 20 * np.log10(np.maximum(env, 1e-6))
    over = np.maximum(0.0, env_db - th_db)
    gain_db = -over * (1 - 1 / ratio)
    gain = np.power(10, gain_db / 20).astype(np.float32)
    gain = lfilter([1 - rel], [1, -rel], gain)
    out = x * gain[:, None]
    out *= 10 ** (float(makeup_db) / 20)
    return out.astype(np.float32)


def limit(x: np.ndarray, sr: int, ceiling_db: float = -1.0) -> np.ndarray:
    from scipy.ndimage import maximum_filter1d
    from scipy.signal import lfilter
    ceil = 10 ** (ceiling_db / 20.0)
    peak = np.abs(x).max(axis=1).astype(np.float32)
    look = max(8, int(0.006 * sr))
    env = maximum_filter1d(peak, size=look, mode="nearest")
    gain = np.minimum(1.0, ceil / np.maximum(env, 1e-9))
    rel = math.exp(-1 / (0.06 * sr))
    gain = lfilter([1 - rel], [1, -rel], gain).astype(np.float32)
    out = x * gain[:, None]
    return np.clip(out, -ceil, ceil).astype(np.float32)


def make_ir(sr: int, mode: str, decay: float, predelay_ms: float) -> np.ndarray:
    cfg = {
        "hall": dict(damp=0.22, tail=2.1, swell=0.012, pre=1.0),
        "plate": dict(damp=0.62, tail=2.5, swell=0.004, pre=0.55),
        "ambient": dict(damp=0.10, tail=1.55, swell=0.16, pre=1.5),
    }.get(mode, dict(damp=0.22, tail=2.1, swell=0.012, pre=1.0))
    decay = float(min(max(decay, 0.3), 10.0))
    pre = int((max(0.0, float(predelay_ms)) * cfg["pre"]) / 1000 * sr)
    n = max(int(0.3 * sr), int(decay * sr)) + pre + 16
    rng = np.random.default_rng(20261212)
    from scipy.signal import lfilter
    ir = np.zeros((n, 2), dtype=np.float32)
    for ch in range(2):
        noise = rng.standard_normal(n - pre).astype(np.float32)
        lp = lfilter([cfg["damp"]], [1, -(1 - cfg["damp"])], noise).astype(np.float32)
        t = np.arange(n - pre) / sr
        env = np.exp(-t / max(0.12, decay) * 2.6) * ((1 - np.arange(n - pre) / (n - pre)) ** cfg["tail"] * 0.7 + 0.3)
        swell = 1 - np.exp(-t / max(0.004, cfg["swell"] * decay))
        seg = lp * env * swell * 0.9
        early = [(0.004, 0.36), (0.008, 0.30), (0.012, 0.24), (0.019, 0.2), (0.03, 0.14)]
        for tt, g in early:
            idx = int((tt + (0.0013 if ch else 0)) * sr)
            if idx < seg.size:
                seg[idx] += g * (0.85 if ch else 1.0)
        ir[pre:pre + seg.size, ch] = seg
    rms = np.sqrt(np.mean(ir.astype(np.float64) ** 2)) or 1.0
    return (ir / rms * 0.55).astype(np.float32)


def apply_reverb(x: np.ndarray, ir: np.ndarray, mix: float) -> np.ndarray:
    from scipy.signal import fftconvolve
    mix = float(min(max(mix, 0.0), 1.0))
    if mix <= 0.001:
        return x
    wet = np.zeros_like(x)
    for ch in range(2):
        conv = fftconvolve(x[:, ch].astype(np.float64), ir[:, ch].astype(np.float64))[: x.shape[0]]
        wet[:, ch] = conv.astype(np.float32)
    dry_gain = 1 - mix * 0.30
    return (x * dry_gain + wet * mix * 1.05).astype(np.float32)


def detect_key_from_array(y: np.ndarray, sr: int) -> Dict[str, Any]:
    import librosa  # type: ignore
    if y.ndim > 1:
        y = y.mean(axis=1)
    y = y.astype(np.float32)
    if sr != 22050:
        y = librosa.resample(y, orig_sr=sr, target_sr=22050)
        sr = 22050
    max_len = 22050 * 150
    if y.size > max_len:
        y = y[:max_len]
    if y.size < 2048:
        return {"key_index": 0, "scale": "major", "confidence": 0.0, "key": "C", "label": "C Major"}
    chroma = librosa.feature.chroma_cqt(y=y, sr=sr)
    profile = chroma.mean(axis=1)
    profile = profile / (np.linalg.norm(profile) + 1e-9)
    major = np.array([6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88])
    minor = np.array([6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17])
    major = major / np.linalg.norm(major)
    minor = minor / np.linalg.norm(minor)
    scores = []
    for root in range(12):
        scores.append((float(np.dot(profile, np.roll(major, root))), "major", root))
        scores.append((float(np.dot(profile, np.roll(minor, root))), "minor", root))
    scores.sort(reverse=True)
    best = scores[0]
    second = scores[1]
    conf = max(0.0, min(1.0, (best[0] - second[0]) / (abs(best[0]) + 1e-9) * 2.2 + 0.35))
    names = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"]
    return {
        "key_index": best[2],
        "scale": best[1],
        "confidence": round(conf, 3),
        "key": names[best[2]] + ("m" if best[1] == "minor" else ""),
        "label": names[best[2]] + " " + best[1].title(),
    }


def _scale_snap(f0: np.ndarray, allowed: List[int]) -> np.ndarray:
    """Nearest in-scale MIDI note for every frame (0 where unvoiced)."""
    voiced = f0 > 0
    midi = np.zeros_like(f0)
    midi[voiced] = 69 + 12 * np.log2(f0[voiced] / 440.0)
    best = np.copy(midi)
    bestd = np.full_like(midi, 1e9)
    for pc in allowed:
        cand = np.round((midi - pc) / 12.0) * 12.0 + pc
        d = np.abs(cand - midi)
        mask = d < bestd
        bestd = np.where(mask, d, bestd)
        best = np.where(mask, cand, best)
    return np.where(voiced, best, 0.0)


def _smooth_cents(cents: np.ndarray, speed: float, frame_rate: float = 200.0) -> np.ndarray:
    """One-pole retune glide: low speed = natural, high speed = hard tune."""
    speed = float(min(max(speed, 0.0), 100.0)) / 100.0
    # time constant 320 ms (slow) → 6 ms (instant)
    tau = 0.32 * (1 - speed) ** 2 + 0.006
    alpha = 1 - math.exp(-1.0 / (tau * frame_rate))
    out = np.zeros_like(cents)
    acc = 0.0
    for i, c in enumerate(cents):
        acc += (c - acc) * alpha
        out[i] = acc
    return out


def _autotune_granular(x: np.ndarray, sr: int, cents_per_frame: np.ndarray,
                       frame_rate: float, win: int = 3072) -> np.ndarray:
    """Formant-preserving-ish granular pitch shifter used when pyworld is absent."""
    from scipy.signal import resample as sp_resample
    hop = win // 2
    n = x.shape[0]
    out = np.zeros((n + win, 2), dtype=np.float64)
    wsum = np.zeros(n + win, dtype=np.float64)
    window = np.hanning(win).astype(np.float64)
    pos = 0
    fi = 0
    while pos < n:
        seg = x[pos:pos + win]
        if seg.shape[0] < win:
            seg = np.pad(seg, ((0, win - seg.shape[0]), (0, 0)))
        cents = cents_per_frame[min(fi, len(cents_per_frame) - 1)]
        fi += 1
        if abs(cents) < 1.5:
            shifted = seg
        else:
            ratio = 2 ** (cents / 1200.0)
            target_len = max(16, int(round(win / ratio)))
            shifted = np.zeros_like(seg)
            for ch in range(2):
                r = sp_resample(seg[:, ch], target_len)
                if target_len < win:
                    r = np.pad(r, (0, win - target_len))
                shifted[:, ch] = r[:win]
        out[pos:pos + win] += shifted * window[:, None]
        wsum[pos:pos + win] += window
        pos += hop
    wsum[wsum < 1e-6] = 1.0
    return (out[:n] / wsum[:n, None]).astype(np.float32)


def autotune(x: np.ndarray, sr: int, key_index: int, scale: str, strength: float, speed: float) -> Tuple[np.ndarray, bool]:
    """Real pitch correction with the WORLD vocoder (pyworld), granular fallback."""
    try:
        import pyworld as pw  # type: ignore
    except Exception:
        return _autotune_fallback(x, sr, key_index, scale, strength, speed)
    strength = float(min(max(strength, 0.0), 1.0))
    if strength <= 0.01:
        return x, True
    allowed = MAJOR if scale == "major" else MINOR
    allowed = [(int(key_index) + i) % 12 for i in allowed]

    mono = np.ascontiguousarray(x.mean(axis=1).astype(np.float64))
    f0, t = pw.harvest(mono, float(sr), f0_floor=45.0, f0_ceil=1200.0, frame_period=5.0)
    if not np.any(f0 > 0):
        return x, True
    sp = pw.cheaptrick(mono, f0, float(sr))
    ap = pw.d4c(mono, f0, float(sr))

    voiced = f0 > 0
    midi = np.zeros_like(f0)
    midi[voiced] = 69 + 12 * np.log2(f0[voiced] / 440.0)

    best = np.copy(midi)
    bestd = np.full_like(midi, 1e9)
    for pc in allowed:
        cand = np.round((midi - pc) / 12.0) * 12.0 + pc
        d = np.abs(cand - midi)
        mask = d < bestd
        bestd = np.where(mask, d, bestd)
        best = np.where(mask, cand, best)

    cents = (best - midi) * 100.0 * strength
    cents = np.where(voiced, cents, 0.0)

    # retune speed: low = slow glide (natural), high = instant snap
    alpha = 0.02 + (float(min(max(speed, 0.0), 100.0)) / 100.0) * 0.55
    smoothed = np.zeros_like(cents)
    acc = 0.0
    for i, c in enumerate(cents):
        acc += (c - acc) * alpha
        smoothed[i] = acc

    f0_new = f0.copy()
    f0_new[voiced] = f0[voiced] * np.power(2.0, smoothed[voiced] / 1200.0)
    f0_new = np.ascontiguousarray(f0_new, dtype=np.float64)
    out = pw.synthesize(f0_new, np.ascontiguousarray(sp), np.ascontiguousarray(ap), float(sr))
    out = np.asarray(out, dtype=np.float32)
    if out.size < x.shape[0]:
        out = np.pad(out, (0, x.shape[0] - out.size))
    out = out[: x.shape[0]]
    # keep stereo image by mixing the corrected mono with the original side signal
    side = (x[:, 0] - x[:, 1]) * 0.5
    stereo = np.stack([out + side, out - side], axis=1).astype(np.float32)
    return stereo, True


def _autotune_fallback(x: np.ndarray, sr: int, key_index: int, scale: str,
                      strength: float, speed: float) -> Tuple[np.ndarray, bool]:
    """pyworld 없는 환경: librosa pyin + granular pitch shifting."""
    try:
        import librosa  # type: ignore
    except Exception:
        return x, False
    allowed = [(int(key_index) + i) % 12 for i in (MAJOR if scale == "major" else MINOR)]
    mono = x.mean(axis=1).astype(np.float32)
    hop = 256
    f0, _, _ = librosa.pyin(mono, fmin=65, fmax=1200, sr=sr, frame_length=2048, hop_length=hop)
    if f0 is None or not np.any(np.isfinite(f0)):
        return x, False
    f0 = np.nan_to_num(f0, nan=0.0)
    best = _scale_snap(f0, allowed)
    voiced = f0 > 0
    midi = np.zeros_like(f0)
    midi[voiced] = 69 + 12 * np.log2(f0[voiced] / 440.0)
    cents = np.where(voiced, (best - midi) * 100.0 * float(min(max(strength, 0), 1)), 0.0)
    frame_rate = sr / hop
    cents = _smooth_cents(cents, speed, frame_rate)
    # resample the correction contour to the granular hop rate (win/2)
    win = 3072
    gran_frames = int(np.ceil(x.shape[0] / (win / 2))) + 1
    idx = np.linspace(0, len(cents) - 1, gran_frames)
    cents_g = np.interp(idx, np.arange(len(cents)), cents)
    return _autotune_granular(x, sr, cents_g, frame_rate, win=win), True


def denoise(x: np.ndarray, sr: int, strength: float = 0.7) -> np.ndarray:
    try:
        import noisereduce as nr  # type: ignore
    except Exception:
        return x
    out = np.zeros_like(x)
    for ch in range(2):
        out[:, ch] = nr.reduce_noise(
            y=x[:, ch].astype(np.float32), sr=sr,
            stationary=False, prop_decrease=float(strength),
        )[: x.shape[0]]
    return out


def write_wav24(path: Path, x: np.ndarray, sr: int) -> None:
    import soundfile as sf  # type: ignore
    sf.write(str(path), np.clip(x, -1.0, 1.0), sr, subtype="PCM_24")


def align(a: np.ndarray, b: np.ndarray, offset_ms: float) -> Tuple[np.ndarray, np.ndarray]:
    off = int(round(offset_ms / 1000 * SR_OUT))
    if off > 0:
        a = np.pad(a, ((off, 0), (0, 0)))
    elif off < 0:
        b = np.pad(b, ((-off, 0), (0, 0)))
    n = max(a.shape[0], b.shape[0])
    if a.shape[0] < n:
        a = np.pad(a, ((0, n - a.shape[0]), (0, 0)))
    if b.shape[0] < n:
        b = np.pad(b, ((0, n - b.shape[0]), (0, 0)))
    return a, b


def normalize_peak(x: np.ndarray, target_db: float) -> np.ndarray:
    peak = float(np.max(np.abs(x))) if x.size else 0.0
    if peak <= 0:
        return x
    target = 10 ** (float(target_db) / 20.0)
    return (x * (target / peak)).astype(np.float32)


def do_master(job: Job, vocal_path: Optional[Path], inst_path: Optional[Path], params: Dict[str, Any]) -> None:
    t0 = time.time()
    if not vocal_path and not inst_path:
        raise ValueError("보컬 또는 MR 파일이 필요합니다.")

    p = {
        "clarity": {"on": True, "lowcut": 80, "gate": -55, "precise": False},
        "tune": {"on": True, "key": "auto", "scale": "major", "speed": 45, "amount": 100},
        "eq": {"on": True, "low": 0, "mud": 0, "presence": 0, "air": 0},
        "comp": {"on": True, "amount": 45, "makeup": 2, "limiter": True},
        "space": {"on": True, "mode": "hall", "mix": 18, "decay": 2.4, "predelay": 24},
        "vocalGain": 0, "instGain": 0, "offset": 0, "targetPeak": -1,
    }
    for key, val in (params or {}).items():
        if isinstance(val, dict) and isinstance(p.get(key), dict):
            p[key].update(val)
        elif key in p:
            p[key] = val

    job_log(job, "오디오 디코딩 (48 kHz stereo)", 6, "디코딩")
    vocal = decode_audio(vocal_path, SR_OUT) if vocal_path else np.zeros((1, 2), dtype=np.float32)
    inst = decode_audio(inst_path, SR_OUT) if inst_path else np.zeros((1, 2), dtype=np.float32)
    job_log(job, f"보컬 {vocal.shape[0] / SR_OUT:.1f}s · MR {inst.shape[0] / SR_OUT:.1f}s", 12)

    key_info = None
    if inst.shape[0] > SR_OUT:
        job_log(job, "MR 키/스케일 감지 (librosa chroma)", 16, "키 감지")
        try:
            key_info = detect_key_from_array(inst, SR_OUT)
            job_log(job, f"감지된 키: {key_info['label']} (신뢰도 {key_info['confidence']:.0%})", 20)
        except Exception as exc:
            job_log(job, f"키 감지 실패: {exc}")

    if vocal.shape[0] > 1:
        c = p["clarity"]
        if c.get("on"):
            if c.get("lowcut", 0):
                vocal = highpass(vocal, SR_OUT, float(c["lowcut"]))
                job_log(job, f"로우컷 {c['lowcut']} Hz", 24)
            if c.get("gate", -80) > -80:
                vocal = noise_gate(vocal, SR_OUT, float(c["gate"]))
                job_log(job, f"노이즈 게이트 {c['gate']} dB", 27)
        if c.get("precise"):
            job_log(job, "정밀 노이즈 제거 (noisereduce)", 30, "노이즈 제거")
            vocal = denoise(vocal, SR_OUT, 0.7)

        t = p["tune"]
        if t.get("on"):
            key_index = None
            scale = t.get("scale", "major")
            if t.get("key") in ("auto", "", None) and key_info:
                key_index = key_info["key_index"]
                scale = key_info["scale"]
            elif t.get("key") not in (None, "", "auto"):
                names = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"]
                try:
                    key_index = names.index(str(t["key"]))
                except ValueError:
                    key_index = 0
            if key_index is not None:
                job_log(job, f"오토튠 · {['C','C#','D','D#','E','F','F#','G','G#','A','A#','B'][key_index]} {scale} · "
                             f"강도 {t.get('amount', 100)}% · 속도 {t.get('speed', 45)}", 34, "오토튠")
                vocal, ok = autotune(vocal, SR_OUT, int(key_index), scale,
                                     float(t.get("amount", 100)) / 100.0, float(t.get("speed", 45)))
                if not ok:
                    job_log(job, "pyworld를 사용할 수 없어 오토튠을 건너뜁니다 (pip install pyworld).")
            else:
                job_log(job, "키를 알 수 없어 오토튠을 건너뜁니다.")

        e = p["eq"]
        if e.get("on"):
            vocal = apply_biquad(vocal, *_biquad("lowshelf", SR_OUT, 120, float(e.get("low", 0))))
            vocal = apply_biquad(vocal, *_biquad("peak", SR_OUT, 350, float(e.get("mud", 0)), 1.0))
            vocal = apply_biquad(vocal, *_biquad("peak", SR_OUT, 3200, float(e.get("presence", 0)), 1.1))
            vocal = apply_biquad(vocal, *_biquad("highshelf", SR_OUT, 10000, float(e.get("air", 0))))
            job_log(job, f"EQ low {e.get('low',0):+.1f} / mud {e.get('mud',0):+.1f} / "
                         f"presence {e.get('presence',0):+.1f} / air {e.get('air',0):+.1f} dB", 46)

        cp = p["comp"]
        if cp.get("on"):
            vocal = compress_vocal(vocal, SR_OUT, float(cp.get("amount", 45)), float(cp.get("makeup", 0)))
            job_log(job, f"보컬 컴프레서 {cp.get('amount')} · 메이크업 {cp.get('makeup'):+.1f} dB", 56)

        sp = p["space"]
        if sp.get("on") and float(sp.get("mix", 0)) > 0:
            job_log(job, f"리버브 {sp.get('mode')} · mix {sp.get('mix')}% · decay {sp.get('decay')}s · pre {sp.get('predelay')}ms", 62, "리버브")
            ir = make_ir(SR_OUT, str(sp.get("mode", "hall")), float(sp.get("decay", 2.4)), float(sp.get("predelay", 24)))
            vocal = apply_reverb(vocal, ir, float(sp.get("mix", 18)) / 100.0)

        vocal = vocal * (10 ** (float(p.get("vocalGain", 0)) / 20.0))
    inst = inst * (10 ** (float(p.get("instGain", 0)) / 20.0))

    job_log(job, "보컬 + MR 합치기", 74, "믹스다운")
    vocal, inst = align(vocal, inst, float(p.get("offset", 0)))
    mix = (vocal + inst).astype(np.float32)

    if p["comp"].get("limiter", True):
        mix = limit(mix, SR_OUT, -1.2)
        job_log(job, "마스터 리미터 적용", 82)
    mix = normalize_peak(mix, float(p.get("targetPeak", -1)))

    out = job.dir / "master.wav"
    write_wav24(out, mix, SR_OUT)
    dur = mix.shape[0] / SR_OUT
    job_log(job, f"마스터 WAV 저장 · {dur:.1f}s · {out.stat().st_size / 1048576:.1f} MB · {time.time() - t0:.0f}s", 99, "완료")

    job.result = {
        "output": f"/download/{job.id}/{out.name}",
        "output_name": (vocal_path.stem if vocal_path else "enp") + "_master.wav",
        "duration": round(dur, 2),
        "sample_rate": SR_OUT,
        "key": key_info["label"] if key_info else None,
        "key_index": key_info["key_index"] if key_info else None,
        "scale": key_info["scale"] if key_info else None,
        "confidence": key_info["confidence"] if key_info else None,
        "elapsed": round(time.time() - t0, 1),
        "chain": {
            "denoise": bool(p["clarity"].get("precise")),
            "autotune": bool(p["tune"].get("on")),
            "eq": bool(p["eq"].get("on")),
            "comp": bool(p["comp"].get("on")),
            "reverb": bool(p["space"].get("on")),
        },
        "log": job.log,
    }


# ----------------------------------------------------------------------------
# FastAPI app
# ----------------------------------------------------------------------------

app = FastAPI(title="ENP RVC backend", version="1.0.0")
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
    expose_headers=["*"],
)


@app.get("/health")
def health():
    seg_ok = module_available("audio_separator")
    return {
        "ok": True,
        "app": "enp-rvc-backend",
        "version": "1.0.0",
        "device": device_name(),
        "gpu": "cuda" in device_name(),
        "engines": {
            "separator": seg_ok,
            "applio": applio_ready(),
            "mastering": module_available("librosa") and module_available("soundfile") and module_available("scipy"),
            "autotune": module_available("pyworld"),
            "noisereduce": module_available("noisereduce"),
            "ffmpeg": bool(which("ffmpeg")),
        },
        "versions": {
            "audio_separator": pkg_version("audio-separator"),
            "torch": pkg_version("torch"),
            "librosa": pkg_version("librosa"),
            "pyworld": pkg_version("pyworld"),
        },
        "models": len(list_models()),
        "applio_dir": str(APPLIO_DIR),
        "python": sys.version.split()[0],
    }


@app.get("/models")
def models():
    return {"models": list_models()}


@app.post("/separate")
async def separate(
    audio: UploadFile = File(...),
    model: str = Form(FLAT_MODEL),
    dereverb: str = Form(""),
    sample_rate: int = Form(44100),
):
    src = save_upload(audio, upload_path(f"upload_{uuid.uuid4().hex[:8]}{Path(audio.filename or 'audio.wav').suffix or '.wav'}"))
    job = start_job("separate", lambda j: do_separate(j, src, model, dereverb, sample_rate))
    return {"job_id": job.id, "status": job.status}


@app.post("/train")
async def train(
    files: List[UploadFile] = File(...),
    model_name: str = Form(...),
    sample_rate: int = Form(48000),
    epochs: int = Form(200),
    vocoder: str = Form("HiFi-GAN"),
    f0_method: str = Form("rmvpe"),
    batch_size: int = Form(8),
):
    name = re.sub(r"[^a-zA-Z0-9_-]", "_", model_name.strip())[:40] or "myvoice"
    uploads = list(files)
    job = start_job("train", lambda j: do_train(j, uploads, name, sample_rate, epochs, vocoder, f0_method, batch_size))
    return {"job_id": job.id, "status": job.status, "model": name}


@app.post("/convert")
async def convert(
    audio: UploadFile = File(...),
    pth: Optional[UploadFile] = File(None),
    index: Optional[UploadFile] = File(None),
    model_id: str = Form(""),
    pitch: int = Form(0),
    f0_method: str = Form("rmvpe"),
    index_rate: float = Form(0.5),
    protect: float = Form(0.33),
    cleanup: str = Form("off"),
):
    src = save_upload(audio, upload_path(f"conv_{uuid.uuid4().hex[:8]}{Path(audio.filename or 'vocal.wav').suffix or '.wav'}"))
    pth_path = None
    idx_path = None
    if pth is not None and pth.filename:
        pth_path = save_upload(pth, upload_path(f"model_{uuid.uuid4().hex[:8]}.pth"))
    if index is not None and index.filename:
        idx_path = save_upload(index, upload_path(f"index_{uuid.uuid4().hex[:8]}.index"))
    job = start_job("convert", lambda j: do_convert(j, src, pth_path, idx_path, model_id,
                                                    int(pitch), f0_method, float(index_rate),
                                                    float(protect), cleanup))
    return {"job_id": job.id, "status": job.status}


@app.post("/analyze")
async def analyze(audio: UploadFile = File(...)):
    path = save_upload(audio, upload_path(f"an_{uuid.uuid4().hex[:8]}{Path(audio.filename or 'audio.wav').suffix or '.wav'}"))
    try:
        y = decode_audio(path, 22050)
        info = detect_key_from_array(y, 22050)
        dur = y.shape[0] / 22050
        bpm = None
        try:
            import librosa
            tempo, _ = librosa.beat.beat_track(y=y.mean(axis=1), sr=22050)
            bpm = float(np.atleast_1d(tempo)[0])
        except Exception:
            pass
        return {**info, "duration": round(dur, 2), "bpm": round(bpm, 1) if bpm else None}
    finally:
        path.unlink(missing_ok=True)


async def _master_impl(
    vocal: Optional[UploadFile],
    inst: Optional[UploadFile],
    params: str,
):
    try:
        payload = json.loads(params or "{}")
    except Exception:
        raise HTTPException(status_code=400, detail="params must be valid JSON")
    vp = save_upload(vocal, upload_path(f"master_v_{uuid.uuid4().hex[:8]}{Path(vocal.filename or 'v.wav').suffix or '.wav'}")) if vocal and vocal.filename else None
    ip = save_upload(inst, upload_path(f"master_i_{uuid.uuid4().hex[:8]}{Path(inst.filename or 'i.wav').suffix or '.wav'}")) if inst and inst.filename else None
    if not vp and not ip:
        raise HTTPException(status_code=400, detail="vocal 또는 inst 파일이 필요합니다.")
    job = start_job("master", lambda j: do_master(j, vp, ip, payload))
    return {"job_id": job.id, "status": job.status}


@app.post("/master")
async def master(
    vocal: Optional[UploadFile] = File(None),
    inst: Optional[UploadFile] = File(None),
    params: str = Form("{}"),
):
    return await _master_impl(vocal, inst, params)


@app.post("/mix")
async def mix_endpoint(
    vocal: Optional[UploadFile] = File(None),
    inst: Optional[UploadFile] = File(None),
    params: str = Form("{}"),
):
    return await _master_impl(vocal, inst, params)


@app.get("/jobs/{job_id}")
def job_status(job_id: str):
    job = JOBS.get(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="job not found")
    return job.snapshot()


@app.get("/download/{job_id}/{filename}")
def download(job_id: str, filename: str):
    job = JOBS.get(job_id)
    base = job.dir if job else JOBS_DIR / job_id
    target = (base / Path(filename).name).resolve()
    if not str(target).startswith(str(base.resolve())) or not target.exists():
        raise HTTPException(status_code=404, detail="file not found")
    return FileResponse(str(target), media_type="audio/wav", filename=target.name)


@app.get("/model/{model_id}/{what}")
def download_model(model_id: str, what: str):
    model_id = re.sub(r"[^a-zA-Z0-9_-]", "_", model_id)
    ext = "pth" if what == "pth" else "index" if what == "index" else None
    if not ext:
        raise HTTPException(status_code=404, detail="unknown file")
    target = MODELS_DIR / model_id / f"{model_id}.{ext}"
    if not target.exists():
        raise HTTPException(status_code=404, detail="model not found")
    return FileResponse(str(target), filename=target.name)


@app.delete("/jobs/{job_id}")
def drop_job(job_id: str):
    job = JOBS.pop(job_id, None)
    if job:
        shutil.rmtree(job.dir, ignore_errors=True)
    return {"ok": True}


@app.on_event("startup")
def _startup():
    cleanup_jobs()
    cleanup_uploads()
    print("ENP RVC backend ready:", json.dumps({
        "device": device_name(),
        "separator": module_available("audio_separator"),
        "applio": applio_ready(),
        "models": len(list_models()),
    }, ensure_ascii=False), flush=True)


def main():
    parser = argparse.ArgumentParser(description="ENP RVC backend")
    parser.add_argument("--host", default="0.0.0.0")
    parser.add_argument("--port", type=int, default=int(os.environ.get("PORT", 8000)))
    parser.add_argument("--reload", action="store_true")
    args = parser.parse_args()
    import uvicorn
    uvicorn.run("server:app" if args.reload else app, host=args.host, port=args.port,
                reload=args.reload, log_level="info")


if __name__ == "__main__":
    main()
