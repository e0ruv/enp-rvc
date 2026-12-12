# 🎙️ ENP RVC · AI Cover Studio

AI 커버용 **보컬 분리 → RVC 모델 학습 → 곡 변환 → Waves 스타일 보컬 믹싱/마스터링**을 한 화면에서 하는 스튜디오입니다.
정적 웹(GitHub Pages) + 무료 Google Colab T4 GPU 백엔드 조합이라 아이폰에서도 그대로 쓸 수 있습니다.

```
enp-rvc/
├─ index.html                  # 앱 셸 (4개 탭) · 상단 📖 사용법 모달
├─ guide.html                  # 공유용 사용 설명서 (링크 하나로 보내는 독립 페이지)
├─ css/app.css                 # 애플 리퀴드 글래스 다크 스튜디오 UI
├─ css/guide.css               # 설명서 페이지 스타일
├─ js/wave.js                  # 파형·포맷 유틸
├─ js/mix.js                   # WebAudio 보컬 체인 · IR 리버브 · 오프라인 렌더 · 분석(FFT)
├─ js/app.js                   # 상태·탭·API·작업 폴링·자동 믹싱
├─ manifest.webmanifest · sw.js · icons/   # PWA
├─ backend/
│  ├─ server.py                # FastAPI · 실제 엔진 오케스트레이션
│  ├─ requirements.txt
│  ├─ colab_enp_rvc.ipynb      # 코랩 원클릭 GPU 백엔드
│  └─ README.md                # 백엔드/트러블슈팅
└─ preview-desktop.png · preview-mobile.png
```

## 사용법 (공유용)

- 스튜디오 상단 **📖 사용법** 버튼 → 모달. 📱 모바일 / 💻 PC 탭으로 나뉘고, 첫 방문에는 한 번 자동으로 열립니다.
- 친구에게 링크 하나만 보내려면 → **`https://e0ruv.github.io/enp-rvc/guide.html`** (모달 안 “웹 설명서 새 창으로”에서도 열립니다).
  - 코랩 열기 원클릭 · `런타임 → 모두 실행 → ⚡ 원탭` 3단계(화면 모형 포함) · 기기별 유지 팁 · 탭별 기능 · FAQ · 상단/하단 `링크 복사`.
- 3단계 요약: **① 코랩 노트북 열기 → ② 런타임 → 모두 실행(경고는 “무시하고 계속 실행”) → ③ 마지막 셀의 ⚡ 원탭 버튼**.


## 탭별 기능

### 1. 분리 (Separate) — `audio-separator`
- **Mel-Band RoFormer**(기본), FV4(RVC 최적), BS-RoFormer Revive V2(블리드 최소), Viperx 1297(SDR 12.9), Resurrection(빠름·205MB), Demucs v4 4스템
- **에코·리버브 제거**: Mel-Band De-Reverb-Echo V2, anvuew De-Reverb, UVR5 De-Reverb
- Demucs는 비보컬 스템(Drums/Bass/Other)을 자동 합쳐 MR 생성 · 44.1/48 kHz 선택
- 결과 파형·미리듣기·WAV 저장, **변환으로 / 믹싱으로** 원탭 전달

### 2. 학습 (Train) — `Applio` (RVC v2)
- 데이터셋 WAV/MP3/ZIP 다중 업로드(자동 해제) · 40k/48k/32k · 에폭 50~1000
- 보코더 `HiFi-GAN` / `RefineGAN`, 피치 `RMVPE` / `FCPE`, 배치 사이즈
- `preprocess → extract → train → index` 진행률·로그, 체크포인트 기반 실시간 진행
- 완성된 `.pth` + `.index` 다운로드, 내 모델 목록에서 변환에 바로 사용

### 3. 변환 (Convert) — `Applio infer`
- 보컬 파일(분리 탭에서 자동 전달) + 모델(서버 목록/직접 업로드)
- 키 −12~+12 반음, `RMVPE`/`FCPE`, Index Ratio 0~1, Protect 0~0.5, 라이트 노이즈 제거
- 결과 파형·재생·WAV 저장 → 믹싱으로 전달

### 4. 합치기 (Mix) — Waves 스타일 체인
- **✨ MR 자동 매칭 믹싱**: MR/보컬의 RMS·피크·스펙트럼 밀도·다이내믹스를 실제 분석해 게인·HPF·Mud/Presence/Air·컴프·리버브·키를 한 번에 세팅
- **01 Clarity / De-Noise** — 로우컷 20~200 Hz, 노이즈 게이트(−80~−20 dB), 서버 정밀 노이즈 제거(`noisereduce`)
- **02 Tune / Auto-Key** — MR 키/스케일 자동 감지, Key/Scale 수동 선택, Speed(자연↔하드튠)·강도
- **03 Tone EQ** — 실시간 주파수 응답 커브(Canvas), HPF + Low 120 Hz + Mud 350 Hz + Presence 3.2 kHz + Air 10 kHz, WebAudio `BiquadFilterNode` 체인과 1:1
- **04 Vocal Comp** — 컴프레션·메이크업·마스터 리미터(−1 dBTP)
- **05 Space / Reverb** — Valhalla 스타일 `Concert Hall` / `Bright Plate` / `Dreamy Ambient`, Mix %·Decay(s)·Pre-Delay(ms)로 IR 생성(ConvolverNode)
- 원탭 프리셋: `K-POP 보컬` `발라드 에코` `힙합/트랩 타이트` `라이브 홀`
- 보컬/MR 게인, 싱크 오프셋(±500 ms), 실시간 동시 재생, **24-bit WAV 렌더**(백엔드 없이 동작)
- 백엔드 연결 시 **서버 정밀 마스터링**: 자동 키 감지 + pyworld 오토튠 + noisereduce + scipy EQ/컴프/생성형 IR 리버브/룩어헤드 리미터 → 24-bit 48 kHz

## 실행

### A. 웹 스튜디오만 (믹싱은 바로 사용)
`index.html`을 열거나 GitHub Pages에 올리면 됩니다. 4번 믹싱 탭은 백엔드 없이 100% 동작합니다.

### B. GPU 백엔드 (분리·학습·변환·정밀 마스터링)
1. `backend/colab_enp_rvc.ipynb`를 내려받아 `colab.research.google.com` → 파일 → 노트북 업로드
2. 런타임 → 런타임 유형 변경 → **T4 GPU**
3. 셀을 위에서부터 실행 (설치 6~10분)
4. 마지막 셀이 출력하는 **⚡ 원탭으로 ENP RVC 열기** 버튼(=`https://e0ruv.github.io/enp-rvc/?backend=https://xxxx.trycloudflare.com`)을 누르면 백엔드가 자동으로 저장·연결된 상태로 웹 스튜디오가 열립니다. 수동으로 하려면 `https://xxxx.trycloudflare.com` 주소를 상단 **백엔드 URL**에 붙여넣고 **연결 테스트**

> `?backend=주소` 링크는 주소를 `localStorage`에 저장하고 바로 `/health`를 확인한 뒤, 주소창에서 `?backend=` 부분만 지웁니다. 다음부터는 그냥 `https://e0ruv.github.io/enp-rvc/`로 열어도 저장된 백엔드로 자동 연결됩니다.

로컬 NVIDIA PC는 `backend/README.md` 참고 (`python server.py --port 8000`).

## 배포 (GitHub Pages)

```bash
# 저장소 생성은 GitHub 웹에서 e0ruv/enp-rvc 로 만든 뒤
cd /workspace/enp-rvc
git init -b main
git add -A && git commit -m "feat: ENP RVC AI cover studio"
git remote add origin https://github.com/e0ruv/enp-rvc.git
git push -u origin main
# GitHub → Settings → Pages → Branch: main / root
```

백엔드 파일(`backend/`)도 Pages에 함께 올라가므로 코랩 노트북이 `https://e0ruv.github.io/enp-rvc/backend/server.py`를 바로 내려받습니다.

## 검증 결과 (2026-12-12)

- 사용법 모달 · `guide.html` — Playwright **83개 체크 전부 통과** (`work/test_help.py`)
  - 모달: 첫 방문 자동 표시 1회, 📱/💻 기기 탭(선택 저장), 코랩 링크, “웹 설명서 새 창으로”, 세부 설정↔사용법 전환, ESC·X·배경 클릭 닫기
  - `guide.html`: 3단계·기기별·탭별·FAQ 섹션, 링크 복사 3곳, 모바일 390/360/320 · 데스크톱 1440 레이아웃, **가로 오버플로 0 px, 콘솔 에러 0건**
  - 원탭 링크(`?backend=`) 방문에서는 사용법이 자동으로 뜨지 않음(연결 흐름 방해 없음)
- 원탭 자동 연결 14/14 · 다중 파일 대기열 34/34 (`work/test_onetap.py` · `work/test_multiqueue.py`)
- Playwright headless Chromium **65개 체크 전부 통과**
  - 4개 탭 전환, 파일 업로드, 작업 진행 폴링, 파형·EQ 커브·리버브 캔버스 렌더
  - 자동 믹싱 → 파라미터·키 반영 → **WebAudio 오프라인 렌더 WAV(RIFF/WAVE, 3.4 MB)** 생성, 서버 마스터링(`GPU MASTER`) 흐름
  - 코랩 가이드 모달·`.ipynb` 다운로드, `manifest.webmanifest`, 서비스 워커 등록
  - 1440×900 · 390×844(iPhone) · 320×700 레이아웃, **가로 오버플로 0 px**, 콘솔 에러 0건
- 백엔드 실엔진 검증(CPU, 4초 클립): `audio-separator` + **BS-RoFormer Resurrection**으로 보컬/MR 분리 성공(48 kHz 스테레오 WAV), `/master`에서 키 감지(A Major)·오토튠·리버브·리미터 거친 **24-bit WAV** 생성 확인

## 참고

- `RefineGAN` 사전학습은 Applio 기준 **24k/32k**만 제공됩니다. 48 kHz는 HiFi-GAN을 사용하세요(UI가 자동 전환).
- 첫 분리 때 모델(0.2~1.6 GB) 다운로드로 시간이 더 걸립니다.
- 코랩 무료 세션은 약 12시간, 90분 미사용 시 종료되며 터널 주소도 매번 바뀝니다.
