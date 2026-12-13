# ENP RVC 백엔드

웹 스튜디오(`index.html`)가 붙는 GPU 백엔드입니다. **더미가 아니라 실제 오픈소스 엔진**을 호출합니다.

| 엔드포인트 | 엔진 | 하는 일 |
|---|---|---|
| `POST /separate` | `audio-separator` | Mel-Band RoFormer(FV4)로 보컬·MR 분리, 선택 시 Mel-Band De-Reverb(anvuew)로 에코 제거 |
| `POST /train` | `Applio` (RVC v2) | `preprocess → extract(RMVPE/FCPE) → train(HiFi-GAN/RefineGAN) → index` 파이프라인 |
| `POST /convert` | `Applio` | `.pth`(+`.index`) 추론, 키·Index Ratio·Protect·피치 알고리즘 |
| `POST /master` (`/mix`) | `librosa` + `pyworld` + `noisereduce` + `scipy` | 자동 키 감지 → 오토튠 → 노이즈 제거 → EQ → 컴프 → 생성형 IR 리버브 → 리미터 → 24-bit WAV |
| `POST /analyze` | `librosa` | MR의 키/스케일 · BPM · 길이 |
| `GET /health` · `/jobs/{id}` · `/models` · `/download/...` | — | 상태 · 진행률/로그 · 학습 모델 · 결과 파일 |

## 0. RunPod (유료 GPU · 세션 안 끊김) — 권장

RunPod 에서 **PyTorch 템플릿(Ubuntu + CUDA + Python)** GPU Pod 을 만들고,
웹 터미널에서 아래 한 줄만 실행하면 설치 → 서버 기동 → 원탭 링크 출력까지 끝납니다.

```bash
curl -sSL https://raw.githubusercontent.com/e0ruv/enp-rvc/main/backend/runpod_start.sh | bash
```

- `ffmpeg` · `audio-separator[gpu]` · Applio 의존성 · 사전학습 모델(HuBERT·RMVPE·HiFi-GAN)을 자동 설치합니다 (`/workspace` 에 보존).
- 기동 후 `https://<POD_ID>-8000.proxy.runpod.net` 를 계산해 **`⚡ 원탭 링크`**
  (`https://e0ruv.github.io/enp-rvc/?backend=...`)를 크게 출력합니다. 외부 접속까지 `/health` 로 확인합니다.
- Pod 을 Stop → Start 한 뒤 같은 한 줄을 다시 실행하면 설치를 건너뛰고 15~40초에 서버만 뜹니다.
- 옵션: `--foreground` · `--port` · `--pod-id` · `--update` · `--force`
  (`curl -sSL … | bash -s -- --help`)
- 서버가 켜져 있는 동안 과금되므로 사용이 끝나면 Pod 을 **Stop** 하세요.
- 로그: `/workspace/enp-rvc-server/server.log`, 수동 재실행: `/workspace/enp-rvc-server/start.sh`

## 1. Google Colab (무료 T4) — 권장

`colab_enp_rvc.ipynb`를 Colab에 올리고 위에서부터 실행합니다.

1. 런타임 → 런타임 유형 변경 → **T4 GPU**
2. 셀 3~6: `audio-separator[gpu]`, Applio 엔진, `server.py`, 사전학습 모델 설치 (6~10분)
3. 셀 7: 서버 + `cloudflared` 터널 → `https://xxxx.trycloudflare.com` 출력
4. 그 주소를 웹 스튜디오 상단 **백엔드 URL**에 붙여넣고 **연결 테스트**

- 주소는 세션마다 새로 발급됩니다. 탭을 닫으면 서버도 꺼집니다.
- `USE_DRIVE = True`면 학습 모델이 `MyDrive/enp-rvc-work`에 남아 다음 세션에서도 보입니다.
- 무료 T4는 약 12시간/세션, 90분 미사용 시 종료됩니다.

## 2. 로컬 PC (Windows + NVIDIA GPU) — 0원 · 무제한 · 끊김 없음

**윈도우 원클릭:** 저장소를 받고 `backend\pc_start.bat` 을 더블클릭합니다.
PyTorch CUDA · audio-separator · Applio · 사전학습 모델 설치 → `http://localhost:8000` 기동 →
원탭 링크(`https://e0ruv.github.io/enp-rvc/?backend=http://localhost:8000`) 까지 자동입니다.
첫 실행 6~12분(약 5GB), 두 번째부터 20~40초.

```
git clone https://github.com/e0ruv/enp-rvc.git
cd enp-rvc\backend
pc_start.bat
```

- 준비물: Windows 10/11 · NVIDIA GPU(RTX 20/30/40/50, VRAM 6GB+ 권장) · Python 3.10~3.12 · Git
- 옵션: `--port 8001` · `--no-browser` · `--force`(PyTorch CUDA 재설치) · `--cpu` · `--help`
- 학습 모델·분리 결과는 `backend/work`, Applio 체크아웃은 `backend/Applio` 에 남습니다.
- `pyworld` 는 윈도우용 휠이 없어 설치에 실패할 수 있습니다(오토튠만 피치시프트로 대체, 나머지 정상).

**수동 설치(Linux/macOS 포함):**

```bash
cd backend
pip install -r requirements.txt
git clone --depth 1 https://github.com/IAHispano/Applio.git Applio
grep -viE '^(torch|onnxruntime|nvidia-)' Applio/requirements-engine.txt > /tmp/applio-req.txt
pip install -r /tmp/applio-req.txt
(cd Applio && python core.py prerequisites)
python server.py --port 8000
```

웹 스튜디오에서 `http://localhost:8000` 입력. 같은 Wi-Fi의 아이폰에서는 `http://<PC-IP>:8000`
(사이트가 HTTPS면 혼합 콘텐츠가 차단될 수 있어, 폰에서는 코랩 터널 주소를 쓰는 편이 안전합니다).

## 3. 환경변수

| 변수 | 기본값 | 설명 |
|---|---|---|
| `ENP_RVC_WORK` | `backend/work` | 작업/모델 저장 위치 (Drive로 지정하면 영구 보존) |
| `ENP_RVC_APPLIO` | `backend/Applio` | Applio 체크아웃 경로 |
| `PORT` | `8000` | 서버 포트 |

## 4. 실제 엔진 세부

### 분리 (audio-separator)
- 기본 모델 `mel_band_roformer_vocals_fv4_gabox.ckpt` — Mel-Band RoFormer · FV4 (RVC 최적 · 최고급). 보컬분리 모델은 이 하나만 남겼습니다(`VOCAL_MODELS`).
- 디리버브: `dereverb_mel_band_roformer_anvuew_sdr_19.1729.ckpt` (Mel-Band De-Reverb · anvuew, SDR 19.2 · 최고급) 하나만 유지(`DEREVERB_MODELS`), 선택 입력입니다.
- 모델은 첫 사용 시 `work/models/separator`로 자동 다운로드되고 SHA-256 검증을 거칩니다.

### 학습 · 변환 (Applio RVC v2)
- CLI를 그대로 사용합니다: `python core.py preprocess|extract|train|index|infer ...`
- 피치 `rmvpe`(기본)/`fcpe`, 보코더 `HiFi-GAN`/`RefineGAN`
- **RefineGAN 사전학습은 24k/32k만 제공**됩니다(Applio `ensure_pretrained` 기준). 48 kHz는 HiFi-GAN을 쓰세요. 서버가 이 조합을 거부합니다.
- 결과물: `logs/<모델>/<모델>.pth`, `<모델>.index` → `work/models/trained/<모델>/`로 복사 후 `/models`에 노출
- 긴 곡은 Applio가 내부적으로 세그먼트 처리합니다.

### 마스터링 (`/master`)
1. `ffmpeg`로 48 kHz 스테레오 디코딩
2. (선택) 로우컷 2차 버터워스 + 노이즈 게이트 (one-pole envelope)
3. (선택) `noisereduce` 정밀 노이즈 제거
4. (선택) **자동 키 감지**(librosa `chroma_cqt` + Krumhansl-Schmuckler) 후 **pyworld WORLD 보코더 오토튠** (강도·리튠 속도 반영, pyworld 없으면 granuler 피치시프트 폴백)
5. EQ: Low 120 Hz shelf · Mud 350 Hz peak · Presence 3.2 kHz peak · Air 10 kHz shelf (브라우저 `BiquadFilterNode`와 동일 주파수/Q)
6. 보컬 컴프레서 + 메이크업
7. **Valhalla 스타일 리버브**: `hall` / `plate` / `ambient` 모드, Mix %·Decay(s)·Pre-Delay(ms)로 IR 생성 후 FFT 컨볼루션
8. 보컬 + MR 싱크 정렬 → 룩어헤드 리미터 → 목표 피크 정규화 → **24-bit WAV**

## 5. 문제 해결

| 증상 | 확인 |
|---|---|
| `연결 실패` | 코랩 셀 7이 아직 실행 중인지, 주소가 `https://`인지, 세션이 끊기지 않았는지 |
| `audio-separator가 설치되지 않았습니다` | 셀 3 실행. GPU는 `--env_info`로 CUDA provider 확인 |
| 첫 분리가 매우 느림 | 모델(0.9~1.6 GB) 다운로드 중. 두 번째부터 빨라집니다 |
| `Applio를 찾을 수 없습니다` | 셀 4 실행 또는 `ENP_RVC_APPLIO` 경로 확인 |
| 학습이 `exit code 1` | 데이터셋이 45초 미만이거나 형식이 깨진 경우. 로그의 마지막 20줄 확인 |
| CUDA OOM | 배치 사이즈를 4로, 에폭을 줄이고 다시 실행 |
| 터널은 열리는데 502 | 서버 로그 `/content/enp-rvc-server.log` 확인. `pkill -f server.py` 후 셀 7 재실행 |

## 6. 보안

`trycloudflare.com` 주소를 아는 사람은 누구나 이 GPU를 쓸 수 있습니다. 공유하지 말고,
사용이 끝나면 **셀 9(서버·터널 종료)** 를 실행하세요. 업로드 파일은 `ENP_RVC_WORK/uploads`에
24시간 후 자동 정리되고, 작업 폴더는 8시간 뒤 정리됩니다.
