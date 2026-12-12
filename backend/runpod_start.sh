#!/usr/bin/env bash
# ============================================================================
#  🎙️  ENP RVC · RunPod 원클릭 설치 + 실행 스크립트
#
#  RunPod PyTorch 템플릿(Ubuntu + CUDA + Python) Pod 의 터미널에서 아래 한 줄:
#
#    curl -sSL https://raw.githubusercontent.com/e0ruv/enp-rvc/main/backend/runpod_start.sh | bash
#
#  하는 일
#    1) 시스템 패키지  ffmpeg · libsndfile1        (이미 있으면 생략)
#    2) server.py      최신본 내려받기 (3개 미러 → 저장소 클론 폴백)
#    3) 파이썬 패키지  audio-separator[gpu] · fastapi · uvicorn · librosa ·
#                      soundfile · noisereduce · pyworld   (import 되면 생략)
#    4) Applio(RVC v2) 클론 + 의존성 + 사전학습 모델(HuBERT·RMVPE·HiFi-GAN) (있으면 생략)
#    5) uvicorn server:app --host 0.0.0.0 --port 8000 백그라운드 기동
#    6) https://<POD_ID>-8000.proxy.runpod.net 주소로 ⚡원탭 링크 출력
#
#  옵션
#    --foreground        서버 로그를 화면에 계속 따라갑니다 (Ctrl+C 는 로그만 중지)
#    --port 8000         포트 변경
#    --pod-id <POD_ID>   RUNPOD_POD_ID 가 없을 때 직접 지정 (원탭 링크 생성용)
#    --update            Applio 를 최신 main 으로 갱신
#    --force             시스템/파이썬/Applio 의존성을 다시 설치
#    -h, --help          도움말
#
#  Pod 를 Stop → Start 한 뒤에는 같은 한 줄을 다시 실행하면 됩니다.
#  (설치 단계는 자동으로 건너뛰고 15~40초 안에 서버만 다시 뜹니다.)
#  학습 모델·업로드 결과는 /workspace 아래에 남으므로 Pod 를 재시작해도 유지됩니다.
# ============================================================================
set -Eeo pipefail

# ---------------------------------------------------------------------------
# 0) `curl ... | bash` 로 실행되면 스크립트 본문이 stdin 파이프에 들어 있습니다.
#    apt / pip / git 이 stdin 을 읽어 스크립트를 삼키지 않도록, 임시 파일로
#    복사한 뒤 그 파일을 다시 실행합니다.
# ---------------------------------------------------------------------------
if [ -z "${BASH_SOURCE[0]:-}" ] && [ "${ENP_RUNPOD_BOOTSTRAPPED:-0}" != "1" ]; then
  _self_url="${ENP_RUNPOD_SELF_URL:-https://raw.githubusercontent.com/e0ruv/enp-rvc/main/backend/runpod_start.sh}"
  _tmp_self="$(mktemp /tmp/enp-rvc-runpod.XXXXXX.sh 2>/dev/null || echo /tmp/enp-rvc-runpod.sh)"
  if curl -fsSL --max-time 60 "$_self_url" -o "$_tmp_self" 2>/dev/null && [ -s "$_tmp_self" ]; then
    ENP_RUNPOD_BOOTSTRAPPED=1 exec bash "$_tmp_self" "$@" </dev/null
  fi
  rm -f "$_tmp_self" 2>/dev/null || true
  echo "[ENP RVC] 스크립트 사본을 만들지 못했습니다. 그대로 진행합니다."
fi

# ---------------------------------------------------------------------------
# 설정
# ---------------------------------------------------------------------------
REPO="${ENP_RVC_REPO:-e0ruv/enp-rvc}"
BRANCH="${ENP_RVC_BRANCH:-main}"
RAW_URL="https://raw.githubusercontent.com/${REPO}/${BRANCH}"
STUDIO_URL="https://e0ruv.github.io/enp-rvc/"
APPLIO_REPO="https://github.com/IAHispano/Applio.git"

ROOT="${ENP_RVC_DIR:-/workspace/enp-rvc-server}"     # server.py · 로그 · 의존성 목록
APPLIO="${ENP_RVC_APPLIO:-/workspace/Applio}"        # RVC v2 엔진 체크아웃
WORK="${ENP_RVC_WORK:-/workspace/enp-rvc-work}"      # 작업 폴더 · 학습 모델 · 분리 모델
PORT="${PORT:-8000}"

usage() {
  cat <<EOF
🎙️  ENP RVC · RunPod 원클릭 스크립트

사용법
  curl -sSL ${RAW_URL}/backend/runpod_start.sh | bash
  curl -sSL ${RAW_URL}/backend/runpod_start.sh | bash -s -- --pod-id <POD_ID> --foreground

옵션
  --foreground, -f      서버 로그를 화면에 계속 따라갑니다 (Ctrl+C 는 로그만 중지)
  --port <N>            포트 변경 (기본 8000)
  --pod-id <POD_ID>     RUNPOD_POD_ID 가 없을 때 직접 지정 (⚡원탭 링크 생성용)
  --update              Applio 를 최신 main 으로 갱신
  --force               시스템/파이썬/Applio 의존성을 다시 설치
  -h, --help            이 도움말

고정 경로 (환경변수로 변경 가능)
  설치 위치  \$ENP_RVC_DIR     = /workspace/enp-rvc-server
  Applio     \$ENP_RVC_APPLIO  = /workspace/Applio
  작업 폴더  \$ENP_RVC_WORK    = /workspace/enp-rvc-work
EOF
}

FOREGROUND=0
FORCE=0
UPDATE_APPLIO=0
POD_ARG=""

while [ $# -gt 0 ]; do
  case "$1" in
    --foreground|-f) FOREGROUND=1 ;;
    --force)         FORCE=1 ;;
    --update)        UPDATE_APPLIO=1 ;;
    --port)          PORT="${2:-}"; shift ;;
    --port=*)        PORT="${1#*=}" ;;
    --pod-id)        POD_ARG="${2:-}"; shift ;;
    --pod-id=*)      POD_ARG="${1#*=}" ;;
    -h|--help)       usage; exit 0 ;;
    *) echo "[ENP RVC] 알 수 없는 옵션: $1 (무시하고 진행)" ;;
  esac
  shift
done

POD_ID="${POD_ARG:-${RUNPOD_POD_ID:-}}"
case "$PORT" in
  ''|*[!0-9]*) echo "[ENP RVC] --port 값이 올바르지 않아 8000 을 사용합니다"; PORT=8000 ;;
esac

mkdir -p "$ROOT" "$WORK"
LOGDIR="$ROOT/logs"
mkdir -p "$LOGDIR"
SERVER_LOG="$ROOT/server.log"
PIDFILE="$ROOT/server.pid"

# ---------------------------------------------------------------------------
# 출력 도우미
# ---------------------------------------------------------------------------
if [ -t 1 ]; then
  C_RST=$'\033[0m'; C_B=$'\033[1m'; C_C=$'\033[36m'
  C_G=$'\033[32m'; C_Y=$'\033[33m'; C_R=$'\033[31m'; C_D=$'\033[2m'
else
  C_RST=''; C_B=''; C_C=''; C_G=''; C_Y=''; C_R=''; C_D=''
fi
say()  { printf '%s\n' "$*"; }
step() { printf '\n%s▸ %s%s\n' "$C_B$C_C" "$*" "$C_RST"; }
ok()   { printf '  %s✓%s %s\n' "$C_G" "$C_RST" "$*"; }
warn() { printf '  %s!%s %s\n' "$C_Y" "$C_RST" "$*"; }
info() { printf '  %s·%s %s\n' "$C_D" "$C_RST" "$*"; }
die()  { printf '\n%s✗ %s%s\n' "$C_B$C_R" "$*" "$C_RST" >&2; exit 1; }
rule() { printf '%s\n' "${C_D}────────────────────────────────────────────────────────────────────────${C_RST}"; }

# ---------------------------------------------------------------------------
# 파이썬 찾기
# ---------------------------------------------------------------------------
PY=""
for _cand in "${ENP_PYTHON:-}" python3 python; do
  [ -n "$_cand" ] || continue
  command -v "$_cand" >/dev/null 2>&1 || continue
  if "$_cand" -c 'import sys; sys.exit(0 if sys.version_info >= (3, 10) else 1)' 2>/dev/null; then
    PY="$(command -v "$_cand")"
    break
  fi
done
[ -n "$PY" ] || die "Python 3.10 이상을 찾지 못했습니다. RunPod 의 PyTorch 템플릿 Pod 인지 확인하세요."

export ENP_RVC_WORK="$WORK"
export ENP_RVC_APPLIO="$APPLIO"
export APPLIO_LOGS_DIR="$APPLIO/logs"
export HF_HOME="${HF_HOME:-$WORK/.cache/huggingface}"
export TORCH_HOME="${TORCH_HOME:-$WORK/.cache/torch}"
export PYTORCH_CUDA_ALLOC_CONF="${PYTORCH_CUDA_ALLOC_CONF:-expandable_segments:True}"
export PIP_DISABLE_PIP_VERSION_CHECK=1
export GIT_TERMINAL_PROMPT=0

# ---------------------------------------------------------------------------
# 0. 환경 요약
# ---------------------------------------------------------------------------
say ""
say "${C_B}🎙️  ENP RVC · RunPod 원클릭 설치${C_RST}"
rule
info "Pod ID   : ${POD_ID:-<없음 — RUNPOD_POD_ID 미설정>}"
info "설치 위치: $ROOT"
info "Applio   : $APPLIO"
info "작업 폴더: $WORK"
info "포트     : $PORT"
"$PY" - <<'PY' || true
import sys
print(f"  · Python  : {sys.version.split()[0]}  ({sys.executable})")
try:
    import torch
    cuda = torch.version.cuda or "-"
    print(f"  · PyTorch : {torch.__version__}  (CUDA {cuda})")
    if torch.cuda.is_available():
        p = torch.cuda.get_device_properties(0)
        print(f"  · GPU     : {p.name} · VRAM {p.total_memory/1024**3:.1f} GB · {torch.cuda.device_count()} device(s)")
    else:
        print("  ! GPU 없음 — CPU 로는 분리·학습이 매우 느립니다. GPU Pod 인지 확인하세요.")
except Exception as e:  # noqa: BLE001
    print(f"  ! torch 를 불러오지 못했습니다: {e}")
PY
df -h "$ROOT" 2>/dev/null | awk 'NR==2 {printf "  · 디스크  : 여유 %s / 전체 %s (%s)\n", $4, $2, $6}'
info "처음 설치는 6~12분, 두 번째부터는 15~40초입니다."
rule

# ---------------------------------------------------------------------------
# 1. 시스템 패키지
# ---------------------------------------------------------------------------
step "1/6  시스템 패키지 (ffmpeg · libsndfile1 · git)"
_need_apt=0
command -v ffmpeg >/dev/null 2>&1 || _need_apt=1
command -v git >/dev/null 2>&1 || _need_apt=1
ldconfig -p 2>/dev/null | grep -q 'libsndfile' || _need_apt=1
if [ "$_need_apt" = 0 ]; then
  ok "이미 설치되어 있습니다"
else
  export DEBIAN_FRONTEND=noninteractive
  if [ "$(id -u)" = 0 ]; then _apt="apt-get"; else _apt="sudo apt-get"; fi
  if { $_apt update -qq && $_apt install -y -qq --no-install-recommends ffmpeg libsndfile1 git; } >>"$LOGDIR/apt.log" 2>&1; then
    ok "ffmpeg · libsndfile1 · git 설치 완료"
  else
    warn "apt 설치 실패 — 로그: $LOGDIR/apt.log"
    warn "수동 실행: apt-get update && apt-get install -y ffmpeg libsndfile1 git"
  fi
fi

# ---------------------------------------------------------------------------
# 2. server.py 최신본
# ---------------------------------------------------------------------------
step "2/6  server.py 내려받기"
_new="$ROOT/.server.py.new"
_src=""
for _u in "$RAW_URL/backend/server.py" \
          "https://cdn.jsdelivr.net/gh/${REPO}@${BRANCH}/backend/server.py" \
          "$STUDIO_URL/backend/server.py"; do
  if curl -fsSL --max-time 90 "$_u" -o "$_new" 2>/dev/null && [ -s "$_new" ] && grep -q 'ENP RVC backend' "$_new"; then
    _src="$_u"
    break
  fi
done
if [ -z "$_src" ]; then
  warn "직접 다운로드 실패 — 저장소를 클론해 복사합니다"
  rm -rf "$ROOT/.repo"
  if git clone --depth 1 --branch "$BRANCH" "https://github.com/${REPO}.git" "$ROOT/.repo" >>"$LOGDIR/git.log" 2>&1; then
    cp "$ROOT/.repo/backend/server.py" "$_new"
    _src="git clone ${REPO}@${BRANCH}"
  fi
fi
[ -s "$_new" ] && grep -q 'ENP RVC backend' "$_new" \
  || die "server.py 를 가져오지 못했습니다. 네트워크 또는 저장소 주소를 확인하세요."
if [ -f "$ROOT/server.py" ] && cmp -s "$_new" "$ROOT/server.py"; then
  ok "server.py 최신 상태 (변경 없음)"
  rm -f "$_new"
else
  mv "$_new" "$ROOT/server.py"
  ok "server.py 갱신 ← $_src"
fi
"$PY" -m py_compile "$ROOT/server.py" || die "내려받은 server.py 구문 검사 실패"

# ---------------------------------------------------------------------------
# 3. 파이썬 패키지
# ---------------------------------------------------------------------------
step "3/6  파이썬 패키지 (audio-separator[gpu] · fastapi · librosa · pyworld …)"

deps_ok() {
  "$PY" - >/dev/null 2>&1 <<'PY'
import importlib
need = ["numpy", "scipy", "soundfile", "librosa", "noisereduce", "fastapi", "uvicorn", "audio_separator"]
for m in need:
    importlib.import_module(m)
try:
    import multipart  # noqa: F401  (python-multipart)
except ImportError:
    import python_multipart  # noqa: F401
try:
    import pyworld  # noqa: F401
except ImportError:
    # pyworld 없이도 서버는 뜹니다(오토튠이 피치시프트 폴백으로 동작) — 아래에서 따로 경고
    pass
PY
}

run_pip() {  # run_pip <설명> <pip 인자...>
  local desc="$1"; shift
  local log="$LOGDIR/pip-$(date +%H%M%S)-$$.log"
  if "$PY" -m pip -q install --no-cache-dir "$@" >>"$log" 2>&1; then
    ok "$desc"
    return 0
  fi
  warn "pip 실패 — $desc"
  tail -n 20 "$log" | sed 's/^/      /'
  info "전체 로그: $log"
  return 1
}

if [ "$FORCE" = 0 ] && deps_ok; then
  ok "이미 설치되어 있습니다 (import 확인)"
else
  run_pip "fastapi · uvicorn · python-multipart · soundfile · scipy · librosa · noisereduce" \
    fastapi "uvicorn[standard]" python-multipart soundfile scipy librosa noisereduce \
    || die "기본 API/DSP 패키지 설치에 실패했습니다. 위 pip 로그를 확인하세요."

  if ! run_pip "audio-separator[gpu] (Mel-Band · BS-RoFormer · Demucs · UVR)" "audio-separator[gpu]"; then
    warn "GPU 빌드 실패 → CPU 빌드로 재시도합니다 (분리 속도만 느려집니다)"
    run_pip "audio-separator" "audio-separator" || die "audio-separator 설치에 실패했습니다."
  fi

  if ! run_pip "pyworld (WORLD 보코더 오토튠)" pyworld; then
    warn "휠이 없어 소스 빌드를 시도합니다"
    run_pip "빌드 도구" setuptools wheel cython >/dev/null 2>&1 || true
    run_pip "pyworld (--no-build-isolation)" --no-build-isolation pyworld \
      || warn "pyworld 없이 진행합니다 — 서버 정밀 마스터링의 오토튠이 피치시프트 폴백으로 동작합니다."
  fi
fi

# onnxruntime GPU 프로바이더 확인 (없으면 분리만 CPU 로 돌아 느려집니다)
print_onnx() {
  "$PY" - <<'PY' || true
try:
    import torch
    cuda = torch.version.cuda or ""
except Exception:  # noqa: BLE001
    cuda = ""
try:
    import onnxruntime as ort
    prov = ort.get_available_providers()
    print(f"  · onnxruntime {ort.__version__} providers: {', '.join(prov)}")
    if "CUDAExecutionProvider" not in prov:
        print(f"  ! CUDAExecutionProvider 없음 — 보컬 분리가 CPU 로 동작합니다 (torch CUDA {cuda or '없음'}).")
        try:
            if 0 < int((cuda or "0").split(".")[0]) < 12:
                print("    · CUDA 11.8 Pod 이면: python3 -m pip install 'onnxruntime-gpu==1.17.3' 후 서버를 재시작하세요")
        except Exception:  # noqa: BLE001
            pass
except Exception as e:  # noqa: BLE001
    print(f"  ! onnxruntime 확인 실패: {e}")
PY
}
print_onnx
if ! deps_ok; then
  "$PY" - <<'PY' || true
import importlib
for m in ["numpy", "scipy", "soundfile", "librosa", "noisereduce", "fastapi", "uvicorn", "audio_separator"]:
    try:
        importlib.import_module(m)
    except Exception as e:  # noqa: BLE001
        print(f"  ! import 실패: {m} → {e}")
PY
  die "필수 파이썬 패키지가 준비되지 않았습니다. 위 메시지를 확인하세요."
fi

# ---------------------------------------------------------------------------
# 4. Applio (RVC v2)
# ---------------------------------------------------------------------------
step "4/6  Applio (RVC v2) 엔진"
if [ ! -f "$APPLIO/core.py" ]; then
  rm -rf "$APPLIO"
  if git clone --depth 1 "$APPLIO_REPO" "$APPLIO" >>"$LOGDIR/git.log" 2>&1; then
    ok "Applio 클론 완료 ← $APPLIO_REPO"
  else
    die "Applio 클론에 실패했습니다. 로그: $LOGDIR/git.log"
  fi
else
  ok "이미 클론됨: $APPLIO"
  if [ "$UPDATE_APPLIO" = 1 ]; then
    if git -C "$APPLIO" fetch --depth 1 origin main >>"$LOGDIR/git.log" 2>&1 \
       && git -C "$APPLIO" reset --hard FETCH_HEAD >>"$LOGDIR/git.log" 2>&1; then
      ok "Applio 최신 main 으로 갱신"
    else
      warn "Applio 갱신 실패 — 기존 체크아웃을 그대로 씁니다"
    fi
  fi
fi

# torch/onnxruntime/nvidia-* 줄은 제외합니다.
#   · Pod 의 CUDA torch 를 절대 덮어쓰지 않기 위해
#   · onnxruntime 은 audio-separator[gpu] 가 넣은 onnxruntime-gpu 를 쓰기 위해
#   (torchcrepe · torchfcpe 는 이름이 torch 로 시작하지만 서버의 crepe/fcpe 피치용이라 유지)
REQ_IN="$APPLIO/requirements-engine.txt"
REQ_OUT="$ROOT/applio-requirements.txt"
[ -f "$REQ_IN" ] || die "Applio 의 requirements-engine.txt 를 찾지 못했습니다: $REQ_IN"
grep -viE '^(torch|torchaudio|torchvision|torch_directml|onnxruntime|onnxruntime-gpu|nvidia-[a-z0-9._-]+)([=<>!~;[:space:]]|$)' \
  "$REQ_IN" > "$REQ_OUT"
_applio_sha="$(sha256sum "$REQ_OUT" | cut -d' ' -f1)"
_stamp="$ROOT/.applio-deps.sha"

applio_deps_ok() {
  "$PY" - >/dev/null 2>&1 <<'PY'
import importlib
for m in ["faiss", "librosa", "soundfile", "stftpitchshift", "soxr", "transformers", "torchcrepe"]:
    importlib.import_module(m)
PY
}

if [ "$FORCE" = 0 ] && [ -f "$_stamp" ] && [ "$(cat "$_stamp")" = "$_applio_sha" ] && applio_deps_ok; then
  ok "Applio 의존성 이미 설치됨 ($(wc -l < "$REQ_OUT")개 패키지)"
else
  info "Applio 의존성 $(wc -l < "$REQ_OUT")개 설치 (torch · onnxruntime · nvidia-* 제외)"
  if ! run_pip "Applio 엔진 의존성" -r "$REQ_OUT"; then
    warn "일부 패키지가 실패했습니다 — Colab 과 같은 필터로 한 번 더 시도합니다"
    grep -viE '^(torch|onnxruntime|nvidia-|torch_directml)' "$REQ_IN" > "$REQ_OUT"
    run_pip "Applio 엔진 의존성 (재시도)" -r "$REQ_OUT" \
      || die "Applio 의존성 설치에 실패했습니다. 로그를 확인하세요."
  fi
  applio_deps_ok || warn "'faiss/torchcrepe' 등 일부 모듈이 없습니다 — 학습/피치 일부 기능이 제한될 수 있습니다."
  sha256sum "$REQ_OUT" | cut -d' ' -f1 > "$_stamp"
fi

# 사전학습 모델 (HuBERT/contentvec · RMVPE · FCPE · HiFi-GAN)
prereq_ok() {
  local f
  for f in "$APPLIO/rvc/models/predictors/rmvpe.pt" \
           "$APPLIO/rvc/models/embedders/contentvec/pytorch_model.bin"; do
    [ -s "$f" ] || return 1
  done
  compgen -G "$APPLIO/rvc/models/pretraineds/hifi-gan/f0*.pth" >/dev/null 2>&1 || return 1
  return 0
}

if prereq_ok; then
  ok "사전학습 모델 이미 준비됨 (RMVPE · contentvec · HiFi-GAN)"
else
  info "사전학습 모델 내려받는 중… (HuBERT · RMVPE/FCPE · 24k/32k/40k/48k, 1~3분)"
  if ( cd "$APPLIO" && "$PY" core.py prerequisites ) >>"$LOGDIR/applio-prereq.log" 2>&1; then
    prereq_ok && ok "사전학습 모델 준비 완료" || warn "일부 사전학습 파일이 비어 있습니다 — 로그: $LOGDIR/applio-prereq.log"
  else
    warn "사전학습 다운로드 실패 — 로그: $LOGDIR/applio-prereq.log (분리·변환은 가능, 학습은 제한)"
  fi
fi

# ---------------------------------------------------------------------------
# 5. 서버 기동
# ---------------------------------------------------------------------------
step "5/6  백엔드 서버 기동 (uvicorn server:app · 0.0.0.0:$PORT)"

cat > "$ROOT/env.sh" <<EOF
# runpod_start.sh 가 만든 환경변수 — 수동 재실행용
export ENP_RVC_WORK="$WORK"
export ENP_RVC_APPLIO="$APPLIO"
export APPLIO_LOGS_DIR="$APPLIO/logs"
export HF_HOME="$HF_HOME"
export TORCH_HOME="$TORCH_HOME"
export PYTORCH_CUDA_ALLOC_CONF="$PYTORCH_CUDA_ALLOC_CONF"
export PORT="$PORT"
EOF
cat > "$ROOT/start.sh" <<'EOF'
#!/usr/bin/env bash
# 서버만 다시 켜기 (포그라운드). 로그를 보면서 실행됩니다.
cd "$(dirname "$0")" || exit 1
. ./env.sh
pkill -f "uvicorn server:app" 2>/dev/null || true
exec "$(command -v python3 || command -v python)" -m uvicorn server:app --host 0.0.0.0 --port "${PORT:-8000}"
EOF
chmod +x "$ROOT/start.sh" 2>/dev/null || true

# 이전 인스턴스 정리
if pkill -f "uvicorn server:app" 2>/dev/null; then
  info "이전에 떠 있던 ENP RVC 서버를 종료했습니다"
  sleep 1
fi
pkill -f "server.py --port $PORT" 2>/dev/null || true
[ -f "$PIDFILE" ] && rm -f "$PIDFILE" || true

cd "$ROOT"
{ printf '\n===== %s  uvicorn server:app --port %s =====\n' "$(date '+%F %T')" "$PORT"; } >> "$SERVER_LOG"
nohup "$PY" -m uvicorn server:app --host 0.0.0.0 --port "$PORT" >>"$SERVER_LOG" 2>&1 &
SRV_PID=$!
echo "$SRV_PID" > "$PIDFILE"
disown "$SRV_PID" 2>/dev/null || true

wait_health() {  # 최대 ~180초
  local i
  for i in $(seq 1 90); do
    if curl -fsS --max-time 3 "http://127.0.0.1:$PORT/health" -o "$ROOT/.health.json" 2>/dev/null \
       && grep -q 'enp-rvc-backend' "$ROOT/.health.json"; then
      return 0
    fi
    if [ -n "${SRV_PID:-}" ] && ! kill -0 "$SRV_PID" 2>/dev/null; then
      return 1
    fi
    sleep 2
  done
  return 1
}

if wait_health; then
  ok "서버 준비 완료 (PID $SRV_PID · http://0.0.0.0:$PORT)"
else
  warn "서버가 응답하지 않습니다 — 로그 마지막 30줄:"
  tail -n 30 "$SERVER_LOG" | sed 's/^/      /'
  die "서버 로그를 확인하세요: $SERVER_LOG"
fi

"$PY" - "$ROOT/.health.json" <<'PY' || true
import json, sys
h = json.load(open(sys.argv[1]))
e = h.get("engines", {})
print(f"  · device  : {h.get('device')}  (GPU {'O' if h.get('gpu') else 'X'})")
print("  · engines : " + " · ".join(f"{k}={'O' if v else 'X'}" for k, v in e.items()))
print("  · versions: " + " · ".join(f"{k} {v}" for k, v in (h.get("versions") or {}).items() if v))
missing = [k for k, v in e.items() if not v]
if missing:
    print(f"  ! 준비되지 않은 엔진: {', '.join(missing)}")
PY

# ---------------------------------------------------------------------------
# 6. 원탭 링크
# ---------------------------------------------------------------------------
step "6/6  접속 주소"
PROXY_URL=""
if [ -n "$POD_ID" ]; then
  PROXY_URL="https://${POD_ID}-${PORT}.proxy.runpod.net"
  info "RunPod 프록시로 외부 접속 확인 중…"
  _external=0
  for _i in $(seq 1 10); do
    if curl -fsS --max-time 8 "$PROXY_URL/health" 2>/dev/null | grep -q 'enp-rvc-backend'; then
      _external=1
      break
    fi
    sleep 2
  done
fi

say ""
printf '%s\n' "${C_B}════════════════════════════════════════════════════════════════════════${C_RST}"
if [ -n "$PROXY_URL" ]; then
  ONETAP="${STUDIO_URL}?backend=${PROXY_URL}"
  printf '%s\n' "${C_B}${C_G} ⚡ 원탭 링크${C_RST} ${C_D}— 이 주소만 누르면 백엔드가 자동 연결됩니다${C_RST}"
  say ""
  printf '%s\n' " ${C_B}${C_C}${ONETAP}${C_RST}"
  say ""
  printf '%s\n' " 백엔드 주소 : ${PROXY_URL}"
  if [ "$_external" = 1 ]; then
    printf '%s\n' " 외부 접속   : ${C_G}확인 완료${C_RST} (RunPod 프록시 → /health 응답 OK)"
  else
    printf '%s\n' " 외부 접속   : ${C_Y}아직 응답 없음${C_RST} — 10~30초 뒤 브라우저에서 다시 열어 보세요."
    printf '%s\n' "               계속 안 되면 RunPod Pod 설정에서 HTTP 포트 ${PORT} 를 추가하세요."
  fi
else
  printf '%s\n' "${C_B}${C_Y} ⚠️  RUNPOD_POD_ID 가 없어 원탭 링크를 만들 수 없습니다${C_RST}"
  say ""
  printf '%s\n' " · RunPod Pod 의 터미널(웹 터미널)에서 실행하면 자동으로 채워집니다."
  printf '%s\n' " · 직접 지정: curl -sSL ${RAW_URL}/backend/runpod_start.sh | bash -s -- --pod-id <POD_ID>"
  printf '%s\n' " · 지금은 Pod 안에서만 http://127.0.0.1:${PORT} 로 열립니다."
  printf '%s\n' " · 외부 주소 형식: https://<POD_ID>-${PORT}.proxy.runpod.net"
fi
say ""
printf '%s\n' " 웹 스튜디오 : ${STUDIO_URL}"
printf '%s\n' " 서버 로그   : ${SERVER_LOG}   ${C_D}(tail -f ${SERVER_LOG})${C_RST}"
printf '%s\n' " 학습 모델   : ${WORK}/models/trained   ${C_D}(Pod 재시작해도 유지)${C_RST}"
printf '%s\n' "${C_B}════════════════════════════════════════════════════════════════════════${C_RST}"
say ""
say " 다음에 다시 켤 때 (설치를 건너뛰고 서버만 15~40초에 기동):"
say "   ${C_C}curl -sSL ${RAW_URL}/backend/runpod_start.sh | bash${C_RST}"
say " 사용이 끝나면 RunPod 대시보드에서 Pod 를 ${C_B}Stop${C_RST} 하세요 (켜져 있는 동안 과금됩니다)."
say ""

if [ "$FOREGROUND" = 1 ]; then
  say "${C_D}로그를 따라갑니다 — Ctrl+C 는 로그만 멈추고 서버는 계속 실행됩니다.${C_RST}"
  tail -n 20 -f "$SERVER_LOG"
fi
