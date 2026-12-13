@echo off
setlocal EnableExtensions
title ENP RVC - local GPU backend
cd /d "%~dp0"

rem ==========================================================================
rem  ENP RVC - Windows local backend
rem  0 won / no time limit / no session disconnect  (no Colab, no tunnel)
rem
rem  Needs : Windows 10/11 + NVIDIA GPU + Python 3.10-3.12 + Git
rem  Run   : double-click this file, or type  pc_start.bat  inside backend\
rem  Guide : https://e0ruv.github.io/enp-rvc/guide.html
rem  Flags : --port N  --no-browser  --force  --cpu  --help
rem ==========================================================================

set "PORT=8000"
set "OPEN_BROWSER=1"
set "FORCE=0"
set "USE_CPU=0"
set "STUDIO=https://e0ruv.github.io/enp-rvc/"

:parse_args
if "%~1"=="" goto args_done
if /i "%~1"=="--help" goto usage
if /i "%~1"=="-h" goto usage
if /i "%~1"=="--no-browser" set "OPEN_BROWSER=0"
if /i "%~1"=="--force" set "FORCE=1"
if /i "%~1"=="--cpu" set "USE_CPU=1"
if /i "%~1"=="--port" (
  set "PORT=%~2"
  shift
)
shift
goto parse_args
:args_done

rem -- port must be a number ------------------------------------------------
if "%PORT%"=="" set "PORT=8000"
set "PORT_OK=1"
for /f "delims=0123456789" %%p in ("%PORT%") do set "PORT_OK=0"
if not "%PORT_OK%"=="1" (
  echo  [!] --port value was not a number - using 8000
  set "PORT=8000"
)

set "LOCALURL=http://localhost:%PORT%"
set "ONETAP=%STUDIO%?backend=%LOCALURL%"
set "VENV=%CD%\.venv"
set "PYEXE=%VENV%\Scripts\python.exe"
set "APPLIO=%CD%\Applio"
set "WORKDIR=%CD%\work"
set "SETUPDIR=%WORKDIR%\setup"
set "BASEPY="

echo.
echo  ============================================================
echo    ENP RVC  -  Windows local GPU backend
echo    folder : %CD%
echo    port   : %PORT%
echo  ============================================================
echo.

if not exist "%CD%\requirements.txt" (
  echo  [X] requirements.txt not found.
  echo      Run this file from the backend folder of the enp-rvc repo.
  echo.
  pause
  exit /b 1
)
if not exist "%WORKDIR%" mkdir "%WORKDIR%" >nul 2>nul
if not exist "%SETUPDIR%" mkdir "%SETUPDIR%" >nul 2>nul

rem --------------------------------------------------------------------------
rem 1) GPU
rem --------------------------------------------------------------------------
echo  [1/7] NVIDIA GPU check
where nvidia-smi >nul 2>nul
if errorlevel 1 (
  echo        [!] nvidia-smi not found - no NVIDIA driver/GPU detected.
  echo            Vocal separation will run on CPU ^(much slower^).
  echo            Voice training needs an NVIDIA GPU. Install the driver:
  echo            https://www.nvidia.com/Download/index.aspx
) else (
  for /f "delims=" %%g in ('nvidia-smi -L 2^>nul') do echo        %%g
  echo        VRAM 6 GB or more is recommended.
)

rem --------------------------------------------------------------------------
rem 2) Python 3.10 - 3.12
rem --------------------------------------------------------------------------
echo  [2/7] Python 3.10-3.12
call :probe_py "py -3.12"
call :probe_py "py -3.11"
call :probe_py "py -3.10"
call :probe_py "python3.12"
call :probe_py "python"
if not defined BASEPY (
  echo        [X] Python 3.10-3.12 was not found.
  echo            1^) winget install -e --id Python.Python.3.12
  echo            2^) or https://www.python.org/downloads/
  echo               ^(tick "Add python.exe to PATH" during setup^)
  echo            3^) close this window, open a new one, run pc_start.bat again
  echo.
  pause
  exit /b 1
)

rem --------------------------------------------------------------------------
rem 3) virtual environment
rem --------------------------------------------------------------------------
echo  [3/7] Virtual environment  ^(.venv^)
if exist "%PYEXE%" (
  echo        using existing .venv
) else (
  echo        creating .venv ...
  %BASEPY% -m venv "%VENV%"
  if errorlevel 1 (
    echo        [X] venv creation failed. Re-install Python 3.10-3.12 and retry.
    echo.
    pause
    exit /b 1
  )
)
"%PYEXE%" -m pip install --upgrade pip setuptools wheel --disable-pip-version-check -q
if errorlevel 1 echo        [!] pip self-upgrade skipped

rem --------------------------------------------------------------------------
rem 4) PyTorch with CUDA
rem --------------------------------------------------------------------------
echo  [4/7] PyTorch  ^(CUDA^)
set "TORCH_OK=0"
if "%FORCE%"=="0" (
  "%PYEXE%" -c "import torch,sys;sys.exit(0 if torch.cuda.is_available() else 1)" >nul 2>nul
  if not errorlevel 1 set "TORCH_OK=1"
)
if "%TORCH_OK%"=="1" goto torch_done
if "%USE_CPU%"=="1" goto torch_cpu
if not defined ENP_TORCH_INDEX set "ENP_TORCH_INDEX=https://download.pytorch.org/whl/cu128"
echo        installing torch + torchaudio  ^(this downloads ~2.5 GB^) ...
echo        index: %ENP_TORCH_INDEX%
"%PYEXE%" -m pip install --upgrade torch torchaudio --index-url %ENP_TORCH_INDEX%
if errorlevel 1 (
  echo        [!] CUDA build failed - falling back to CPU torch.
  echo            Vocal separation will be slow, training is not practical.
  goto torch_cpu
)
goto torch_done
:torch_cpu
"%PYEXE%" -m pip install --upgrade torch torchaudio
if errorlevel 1 (
  echo        [X] PyTorch install failed. Check the connection / proxy, then retry.
  echo.
  pause
  exit /b 1
)
:torch_done
"%PYEXE%" -c "import torch;print('        torch',torch.__version__,'| CUDA',torch.version.cuda,'| GPU ready:',torch.cuda.is_available())"

rem --------------------------------------------------------------------------
rem 5) backend packages  (pyworld is installed separately - it often has no
rem    prebuilt Windows wheel, and one failed build must not stop the rest)
rem --------------------------------------------------------------------------
echo  [5/7] Python packages  ^(audio-separator, fastapi, librosa ...^)
set "REQWIN=%SETUPDIR%\requirements-win.txt"
findstr /v /b /i /c:"pyworld" "%CD%\requirements.txt" > "%REQWIN%"
"%PYEXE%" -m pip install --upgrade -r "%REQWIN%"
if errorlevel 1 (
  echo        [!] GPU build of audio-separator failed - retrying CPU build.
  "%PYEXE%" -m pip install --upgrade audio-separator
  if errorlevel 1 (
    echo        [X] Package install failed. Scroll up for the pip error.
    echo.
    pause
    exit /b 1
  )
)
"%PYEXE%" -m pip install pyworld
if errorlevel 1 (
  echo        [!] pyworld not installed  ^(no Windows wheel for this Python^).
  echo            Autotune falls back to pitch-shift - everything else works.
  echo            Optional fix: install "Desktop development with C++" from
  echo            https://visualstudio.microsoft.com/visual-cpp-build-tools/
  echo            then run  "%PYEXE%" -m pip install pyworld
)

rem --------------------------------------------------------------------------
rem 6) Applio  (RVC v2 engine)
rem --------------------------------------------------------------------------
echo  [6/7] Applio  ^(RVC v2 engine^)
if exist "%APPLIO%\core.py" (
  echo        already cloned: %APPLIO%
) else (
  where git >nul 2>nul
  if errorlevel 1 (
    echo        [X] Git not found.
    echo            winget install -e --id Git.Git
    echo            then close this window and run pc_start.bat again.
    echo.
    pause
    exit /b 1
  )
  echo        cloning https://github.com/IAHispano/Applio.git ...
  git clone --depth 1 https://github.com/IAHispano/Applio.git "%APPLIO%"
  if errorlevel 1 (
    echo        [X] git clone failed - check the internet connection and retry.
    echo.
    pause
    exit /b 1
  )
)

echo        installing Applio dependencies  ^(torch / onnxruntime / nvidia-* excluded^)
set "APPREQ=%SETUPDIR%\applio-requirements.txt"
powershell -NoProfile -ExecutionPolicy Bypass -Command "Get-Content -LiteralPath '%APPLIO%\requirements-engine.txt' | Where-Object { -not ($_ -match '^\s*(torch|torchaudio|torchvision|torch_directml|onnxruntime|nvidia-)') -or ($_ -match '^\s*torch(c|f)') } | Set-Content -LiteralPath '%APPREQ%' -Encoding ASCII"
if not exist "%APPREQ%" (
  echo        [X] Could not read %APPLIO%\requirements-engine.txt
  echo.
  pause
  exit /b 1
)
"%PYEXE%" -m pip install --upgrade -r "%APPREQ%"
if errorlevel 1 (
  echo        [!] Some Applio packages failed - retrying once ...
  "%PYEXE%" -m pip install -r "%APPREQ%"
  if errorlevel 1 (
    echo        [X] Applio dependency install failed. Scroll up for the error.
    echo.
    pause
    exit /b 1
  )
)

set "PREREQ=0"
if exist "%APPLIO%\rvc\models\predictors\rmvpe.pt" if exist "%APPLIO%\rvc\models\embedders\contentvec\pytorch_model.bin" set "PREREQ=1"
if "%PREREQ%"=="1" (
  echo        pretrained models already present
) else (
  echo        downloading pretrained models  ^(HuBERT / RMVPE / HiFi-GAN, 1-3 min^) ...
  pushd "%APPLIO%"
  "%PYEXE%" core.py prerequisites
  popd
)

rem --------------------------------------------------------------------------
rem 7) start
rem --------------------------------------------------------------------------
echo  [7/7] Starting the backend
netstat -ano | findstr /c:":%PORT% " | findstr /i /c:"LISTENING" >nul 2>nul
if not errorlevel 1 (
  echo        [!] Port %PORT% is already in use.
  echo            Close the other ENP RVC window, or run:  pc_start.bat --port 8001
)

set "ENP_RVC_WORK=%WORKDIR%"
set "ENP_RVC_APPLIO=%APPLIO%"
set "APPLIO_LOGS_DIR=%APPLIO%\logs"
set "HF_HOME=%WORKDIR%\.cache\huggingface"
set "TORCH_HOME=%WORKDIR%\.cache\torch"
set "PYTORCH_CUDA_ALLOC_CONF=max_split_size_mb:256"
if not exist "%APPLIO%\logs" mkdir "%APPLIO%\logs" >nul 2>nul
if not exist "%HF_HOME%" mkdir "%HF_HOME%" >nul 2>nul
if not exist "%TORCH_HOME%" mkdir "%TORCH_HOME%" >nul 2>nul

echo.
echo  ============================================================
echo    backend : %LOCALURL%
echo.
echo    open this link once  ^(the studio keeps the address^):
echo    %ONETAP%
echo.
echo    or paste this into the studio header "backend URL":
echo    %LOCALURL%
echo.
echo    0 won - no time limit - no disconnects.
echo    Keep this window open while you work. Ctrl+C stops the server.
echo    The Mix tab works in the browser without any backend.
echo  ============================================================
echo.

if "%OPEN_BROWSER%"=="1" start "" /min powershell -NoProfile -WindowStyle Hidden -Command "Start-Sleep -Seconds 8; Start-Process '%ONETAP%'"

"%PYEXE%" -m uvicorn server:app --host 0.0.0.0 --port %PORT%
echo.
echo  [X] The server stopped. Scroll up for the traceback.
echo      port busy      : pc_start.bat --port 8001
echo      broken package : pc_start.bat --force
echo      broken engine  : delete backend\Applio and run again
echo.
pause
exit /b 0

:usage
echo.
echo  ENP RVC - Windows local GPU backend  ^(0 won, no session limits^)
echo.
echo  Usage: pc_start.bat [options]
echo.
echo    --port ^<N^>    port to serve on  ^(default 8000^)
echo    --no-browser  do not open the studio tab
echo    --force       reinstall the PyTorch CUDA build
echo    --cpu         force CPU PyTorch  ^(slow, no GPU^)
echo    -h, --help    this help
echo.
echo  The first run installs PyTorch CUDA, audio-separator, Applio and the
echo  pretrained models: 6-12 min and about 5 GB of disk space.
echo  Later runs start in 20-40 seconds.
echo.
exit /b 0

:probe_py
if defined BASEPY goto :eof
%~1 -c "import sys;raise SystemExit(0 if (3,10)<=sys.version_info[:2]<=(3,12) else 1)" >nul 2>nul
if errorlevel 1 goto :eof
set "BASEPY=%~1"
for /f "delims=" %%v in ('%~1 -c "import sys;print(sys.version.split()[0])" 2^>nul') do echo        Python %%v  ^(via %~1^)
goto :eof
