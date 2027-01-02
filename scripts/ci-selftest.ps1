# CI self-test gate (Windows runner, after packaging). Failure exits 1
# before any release upload. Covers:
#  1) packaged ijkplayer .node real load + local mp4/mkv/ts/avi/mp3/flac
#     + extension-less (.dat copy of mp4) play -- all-formats proof
#     (scripts/ci-player-test.cjs under the packaged exe)
#  2) packaged app real host path: argv mp4 plays, position advances,
#     pause freezes, seek lands, 2x speed, screenshot non-blank,
#     player.log has perf/fps, process exits with no residual
#  3) static identity: tyt name, single ijkplayer kernel, uninstall
#     keeps data. CI has no GPU: hardware decode is NOT asserted.
$ErrorActionPreference = 'Continue'
$results = [ordered]@{}

$pkgExe = Get-ChildItem -Path 'release*' -Recurse -Filter 'tyt-player.exe' -ErrorAction SilentlyContinue |
  Where-Object { $_.FullName -match 'win-unpacked' } | Select-Object -First 1
$nodePkg = Get-ChildItem -Path 'release*' -Recurse -Filter 'ijkplayer-live.node' -ErrorAction SilentlyContinue |
  Where-Object { $_.FullName -match 'win-unpacked' } | Select-Object -First 1
$ffExe = 'ffmpeg-dev/bin/ffmpeg.exe'
Write-Host "[ci-selftest] exe=$($pkgExe.FullName) node=$($nodePkg.FullName) ffmpeg=$(Test-Path $ffExe)"

# --- generate local samples ---
$samplesOk = $false
$mp4 = Join-Path $env:TEMP 'ci-sample.mp4'
$mkv = Join-Path $env:TEMP 'ci-sample.mkv'
$ts  = Join-Path $env:TEMP 'ci-sample.ts'
$mp3 = Join-Path $env:TEMP 'ci-sample.mp3'
$avi = Join-Path $env:TEMP 'ci-sample.avi'
$flac = Join-Path $env:TEMP 'ci-sample.flac'
$dat = Join-Path $env:TEMP 'ci-sample.dat'
# Bigger moov-at-tail mp4 (no +faststart: ffmpeg writes moov at the
# end by default) -- the cold-open shape from the user log (3.4GB
# file, openMs=8478 cold). CI disk is fast/cache-warm, so this
# cannot prove cold-disk speed; it gates the mmap AVIO path
# (avio=mmap), open bytesRead as a small fraction of file size,
# and an openMs ceiling that catches read-amplification /
# serial-wait regressions.
$bigmp4 = Join-Path $env:TEMP 'ci-sample-big.mp4'
# Fragmented MP4 (empty_moov ~1KB at head + 60 moof/mdat + mfra):
# user file B shape -- demuxer scanned every moof at open
# (3724 seeks, openMs=24670 cold). use_mfra_for must stop the
# scan and tfra duration must replace first-fragment duration.
$fragmp4 = Join-Path $env:TEMP 'ci-sample-frag.mp4'
# Fragmented MP4 WITHOUT mfra (skip_trailer drops it): user
# 2026-12-30 18:20 shape (frag=1 mfra=0 openMs=36281
# seekCount=3606). Non-seekable-at-open must stop the scan,
# estimated duration must replace first-fragment duration,
# splice seek must land (libav seek silently clamps to 0).
$fragnomfra = Join-Path $env:TEMP 'ci-sample-frag-nomfra.mp4'
# Fragmented MP4 whose every moof carries the audio traf (and
# its mdat segment) ahead of the video traf, ~4s fragments:
# demux queues dozens of audio packets before the first video
# packet -- user 2027-01-02 resume splice shape
# (aPktsBeforeV=188, firstFrameMs=25473, audio gate crawling
# 700ms per packet). CI opens it with startAt=8 (splice
# presentation), like the user resume. First frame + total
# gate cap are asserted. Built by box surgery
# (scripts/make-audiofirst-sample.cjs reorders trafs + mdat
# segments), NOT setpts+frag_duration (CI 53284632383 muxed
# that interleaved) and NOT a separate audio-only moof ahead
# (CI 53285331277: splice self-check passed, 174 audio
# samples in the first moof, yet aPktsBeforeV=0 -- the CI mov
# demuxer does not hand a lone audio fragment's packets over
# before the first video packet; the user file has both
# trafs in one moof, audio segment first).
$fragaudiofirst = Join-Path $env:TEMP 'ci-sample-frag-audiofirst.mp4'
$fragAudioAv = Join-Path $env:TEMP 'ci-sample-frag-audiofirst-av.mp4'
# Fragmented MP4 with a separate moof/mdat per track, audio
# stream first so each fragment's audio moof precedes its
# video moof, no mfra, 60s of 4s fragments: user 2027-01-02
# 19:29 shape. Splice-resume onto an audio moof queues the
# whole audio segment before the first video sample exists
# in the demuxer index; the first root switch inside
# av_read_frame then scanned every remaining moof on a
# seekable input (readBlockMs=15072, avioJumps=2414 across
# 3.1GB cold; 98ms/avioJumps=3150 hot). Keeping the AVIO
# non-seekable for the whole frag-no-mfra playback parses
# fragments lazily (local proof: 1 jump vs 31 to EOF).
# CI asserts avioJumps stays tiny on this splice path --
# with the old seekable-restore it would jump ~25 times
# (remaining moofs from the 8s splice point).
$fragsepmoof = Join-Path $env:TEMP 'ci-sample-frag-sepmoof.mp4'
# Long Chinese+Japanese filename (user 2026-12-30 打不开 log shape):
# extension sits past char 80; must still open and play.
$longName = Join-Path $env:TEMP 'TEST-001 一个很长很长的中文标题用来测试长文件名打开问题继续加长直到超过八十个字符仍然没有结束 - さくらみこ.mp4'
if (Test-Path $ffExe) {
  & $ffExe -hide_banner -loglevel error -y -f lavfi -i 'testsrc2=duration=14:size=640x360:rate=30' -f lavfi -i 'sine=frequency=440:duration=14' -c:v libx264 -pix_fmt yuv420p -g 30 -c:a aac -shortest $mp4
  & $ffExe -hide_banner -loglevel error -y -f lavfi -i 'testsrc2=duration=14:size=640x360:rate=30' -f lavfi -i 'sine=frequency=550:duration=14' -c:v libx264 -pix_fmt yuv420p -g 30 -c:a aac -shortest $mkv
  & $ffExe -hide_banner -loglevel error -y -f lavfi -i 'testsrc2=duration=14:size=640x360:rate=30' -f lavfi -i 'sine=frequency=660:duration=14' -c:v mpeg2video -g 30 -c:a aac -f mpegts $ts
  & $ffExe -hide_banner -loglevel error -y -f lavfi -i 'sine=frequency=440:duration=6' -c:a libmp3lame $mp3
  & $ffExe -hide_banner -loglevel error -y -f lavfi -i 'testsrc2=duration=10:size=640x360:rate=30' -f lavfi -i 'sine=frequency=770:duration=10' -c:v mpeg4 -g 30 -c:a libmp3lame -shortest $avi
  & $ffExe -hide_banner -loglevel error -y -f lavfi -i 'sine=frequency=880:duration=6' -c:a flac $flac
  & $ffExe -hide_banner -loglevel error -y -f lavfi -i 'testsrc2=duration=30:size=1280x720:rate=30' -f lavfi -i 'sine=frequency=440:duration=30' -c:v libx264 -preset ultrafast -crf 18 -pix_fmt yuv420p -g 30 -c:a aac -shortest $bigmp4
  & $ffExe -hide_banner -loglevel error -y -f lavfi -i 'testsrc2=duration=60:size=640x360:rate=30' -f lavfi -i 'sine=frequency=440:duration=60' -c:v libx264 -preset ultrafast -pix_fmt yuv420p -g 30 -c:a aac -movflags frag_keyframe+empty_moov+default_base_moof -frag_duration 1000000 $fragmp4
  & $ffExe -hide_banner -loglevel error -y -f lavfi -i 'testsrc2=duration=60:size=640x360:rate=30' -f lavfi -i 'sine=frequency=440:duration=60' -c:v libx264 -preset ultrafast -pix_fmt yuv420p -g 30 -c:a aac -movflags frag_keyframe+empty_moov+default_base_moof+skip_trailer -frag_duration 1000000 $fragnomfra
  # Keyframe interval = fragment length (4s) so each moof holds
  # ~173 AAC samples; box surgery then puts the audio traf +
  # segment ahead of video in every fragment.
  & $ffExe -hide_banner -loglevel error -y -f lavfi -i 'testsrc2=duration=20:size=640x360:rate=30' -f lavfi -i 'sine=frequency=440:duration=20' -map 0:v -map 1:a -c:v libx264 -preset ultrafast -pix_fmt yuv420p -g 120 -c:a aac -movflags frag_keyframe+empty_moov+default_base_moof+skip_trailer -frag_duration 4000000 $fragAudioAv
  # Reorder trafs/segments audio-first (self-checks the shape,
  # exits nonzero if not). Node from setup-node; packaged exe
  # as node is the fallback.
  $audioFirstOk = $false
  $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
  if ($nodeCmd) {
    & $nodeCmd.Source 'scripts/make-audiofirst-sample.cjs' $fragAudioAv $fragaudiofirst
    $audioFirstOk = ($LASTEXITCODE -eq 0)
  } elseif ($pkgExe) {
    $env:ELECTRON_RUN_AS_NODE = '1'
    & $pkgExe.FullName 'scripts/make-audiofirst-sample.cjs' $fragAudioAv $fragaudiofirst
    $audioFirstOk = ($LASTEXITCODE -eq 0)
    Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
  }
  Write-Host "[ci-selftest] fragaudiofirst splice ok=$audioFirstOk"
  # Audio stream mapped first: separate_moof writes each
  # fragment's audio moof/mdat ahead of its video moof/mdat.
  & $ffExe -hide_banner -loglevel error -y -f lavfi -i 'testsrc2=duration=60:size=640x360:rate=30' -f lavfi -i 'sine=frequency=440:duration=60' -map 1:a -map 0:v -c:v libx264 -preset ultrafast -pix_fmt yuv420p -g 120 -c:a aac -movflags frag_keyframe+empty_moov+default_base_moof+separate_moof+skip_trailer -frag_duration 4000000 $fragsepmoof
  if (Test-Path $mp4) { Copy-Item $mp4 $dat -Force; Copy-Item $mp4 $longName -Force }
  $samplesOk = (Test-Path $mp4) -and (Test-Path $mkv) -and (Test-Path $ts) -and (Test-Path $mp3) -and (Test-Path $avi) -and (Test-Path $flac) -and (Test-Path $dat) -and (Test-Path $longName) -and (Test-Path $bigmp4) -and (Test-Path $fragmp4) -and (Test-Path $fragnomfra) -and (Test-Path $fragaudiofirst) -and $audioFirstOk -and (Test-Path $fragsepmoof)
}
Write-Host "[ci-selftest] samples ok=$samplesOk"
$results['samples'] = [bool]$samplesOk

# --- 1) native addon real playback ---
$results['native-play'] = $false
if ($pkgExe -and $nodePkg -and $samplesOk) {
  try {
    Add-Type -AssemblyName System.Windows.Forms
    $form = New-Object System.Windows.Forms.Form
    $form.Width = 900; $form.Height = 600; $form.Show()
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $pkgExe.FullName
    $psi.Arguments = '"' + (Resolve-Path 'scripts/ci-player-test.cjs').Path + '"'
    $psi.UseShellExecute = $false; $psi.CreateNoWindow = $true
    $psi.RedirectStandardOutput = $true; $psi.RedirectStandardError = $true
    $psi.EnvironmentVariables['ELECTRON_RUN_AS_NODE'] = '1'
    $psi.EnvironmentVariables['TYT_NULL_AUDIO'] = '1'
    $psi.EnvironmentVariables['TYT_PLAYER_LOG'] = (Join-Path $env:TEMP 'player-native.log')
    $psi.EnvironmentVariables['CI_NODE'] = $nodePkg.FullName
    $psi.EnvironmentVariables['CI_MP4'] = $mp4
    $psi.EnvironmentVariables['CI_MKV'] = $mkv
    $psi.EnvironmentVariables['CI_TS'] = $ts
    $psi.EnvironmentVariables['CI_MP3'] = $mp3
    $psi.EnvironmentVariables['CI_AVI'] = $avi
    $psi.EnvironmentVariables['CI_FLAC'] = $flac
    $psi.EnvironmentVariables['CI_DAT'] = $dat
    $psi.EnvironmentVariables['CI_LONGNAME'] = $longName
    $psi.EnvironmentVariables['CI_BIGMP4'] = $bigmp4
    $psi.EnvironmentVariables['CI_FRAGMP4'] = $fragmp4
    $psi.EnvironmentVariables['CI_FRAGNOMFRA'] = $fragnomfra
    $psi.EnvironmentVariables['CI_FRAGAUDIOFIRST'] = $fragaudiofirst
    $psi.EnvironmentVariables['CI_FRAGSEPMOOF'] = $fragsepmoof
    $psi.EnvironmentVariables['CI_HWND'] = [string]$form.Handle
    $lp = [System.Diagnostics.Process]::Start($psi)
    $outTask = $lp.StandardOutput.ReadToEndAsync()
    $errTask = $lp.StandardError.ReadToEndAsync()
    if (-not $lp.WaitForExit(260000)) { try { $lp.Kill() } catch {}; Write-Host '[ci-selftest] native-play timeout' }
    else { $results['native-play'] = ($lp.ExitCode -eq 0); Write-Host "[ci-selftest] native-play exit=$($lp.ExitCode)" }
    $outTask.Wait(5000) | Out-Null; $errTask.Wait(5000) | Out-Null
    Write-Host $outTask.Result; Write-Host $errTask.Result
    $form.Close()
  } catch { Write-Host "[ci-selftest] native-play error: $($_.Exception.Message)" }
}
Write-Host "[ci-selftest] native-play: $(if ($results['native-play']) {'PASS'} else {'FAIL'})"

# --- 2) packaged app host path ---
$results['app-host'] = $false
if ($pkgExe -and $samplesOk) {
  try {
    $resultJson = Join-Path $env:TEMP 'ci-app-result.json'
    $shotPng = Join-Path $env:TEMP 'ci-smoke.png'
    Remove-Item $resultJson, $shotPng -Force -ErrorAction SilentlyContinue
    $psi2 = New-Object System.Diagnostics.ProcessStartInfo
    $psi2.FileName = $pkgExe.FullName
    $psi2.Arguments = '"' + $mp4 + '"'
    $psi2.UseShellExecute = $false
    $psi2.EnvironmentVariables['TYT_CI_SELFTEST'] = '1'
    $psi2.EnvironmentVariables['TYT_CI_RESULT'] = $resultJson
    $psi2.EnvironmentVariables['TYT_CI_SHOT'] = $shotPng
    $psi2.EnvironmentVariables['TYT_NULL_AUDIO'] = '1'
    $shotDir = Join-Path $env:TEMP 'ci-shots'
    Remove-Item $shotDir -Recurse -Force -ErrorAction SilentlyContinue
    $psi2.EnvironmentVariables['TYT_SCREENSHOT_DIR'] = $shotDir
    # 直播订阅源 sample (user 2026-12-30 19:45): an .m3u with
    # groups whose channel addresses are the local CI samples
    # (playable stand-ins for live URLs). Importing it must
    # create a list named ci-live (file base name), show group
    # headers + channel names (not addresses), and clicking a
    # channel name must play its address.
    $liveM3u = Join-Path $env:TEMP 'ci-live.m3u'
    $mkvFwd = $mkv -replace '\\', '/'
    $mp4Fwd = $mp4 -replace '\\', '/'
    @"
#EXTM3U
#EXTINF:-1 group-title="央视",CI频道一
$mkvFwd
#EXTINF:-1 group-title="卫视",CI频道二
$mp4Fwd
"@ | Set-Content -Path $liveM3u -Encoding UTF8
    $psi2.EnvironmentVariables['TYT_CI_SUBSCRIPTION'] = $liveM3u
    $ap = [System.Diagnostics.Process]::Start($psi2)
    if (-not $ap.WaitForExit(120000)) { try { $ap.Kill() } catch {}; Write-Host '[ci-selftest] app-host timeout' }
    $exitCode = $ap.ExitCode
    Start-Sleep -Seconds 2
    $residual = Get-Process -Name 'tyt-player' -ErrorAction SilentlyContinue
    $json = if (Test-Path $resultJson) { Get-Content $resultJson -Raw } else { '' }
    Write-Host "[ci-selftest] app-host exit=$exitCode residual=$([bool]$residual) result=$json"
    $shotOk = $false
    if (Test-Path $shotPng) {
      Add-Type -AssemblyName System.Drawing
      $bmp = [System.Drawing.Bitmap]::FromFile($shotPng)
      # capturePage sees only the renderer chrome (native picture
      # popup is not in it; stage area is black), and the UI is
      # dark + blue-accent by design, so a coarse distinct-color count
      # cannot tell a healthy UI from a blank one (CI 2026-12-30:
      # colors=8 at step 40 with the app playing fine). Sample
      # densely and judge the chrome itself: blue accent pixels
      # (logo/play button/seek bar, 苹果风格 #0a84ff), light text
      # pixels, dark-UI
      # coverage, and non-dark content in the top bar and bottom
      # controls regions (selftest pauses before capture so the
      # controls are visible). White blank fails accent/dark,
      # black blank fails accent/light/regions, bare background
      # fails accent/light.
      $colors = @{}; $sampled = 0; $accentBlue = 0; $greenResidue = 0; $light = 0; $dark = 0
      $topContent = 0; $bottomContent = 0
      for ($x = 0; $x -lt $bmp.Width; $x += 5) {
        for ($y = 0; $y -lt $bmp.Height; $y += 5) {
          $px = $bmp.GetPixel($x, $y)
          $colors[$px.ToArgb()] = 1; $sampled++
          $lum = 0.2126 * $px.R + 0.7152 * $px.G + 0.0722 * $px.B
          if ($px.B -gt 110 -and $px.B -gt $px.R + 40 -and $px.B -gt $px.G + 20) { $accentBlue++ }
          # No green residue (user 20:28 不要绿色): green-dominant
          # pixels must be ~zero in the chrome + new dark-glass icon.
          if ($px.G -gt 110 -and $px.G -gt $px.R + 40 -and $px.G -gt $px.B + 40) { $greenResidue++ }
          if ($px.R -gt 170 -and $px.G -gt 170 -and $px.B -gt 170) { $light++ }
          if ($lum -lt 45) { $dark++ }
          if ($lum -ge 45) {
            if ($y -lt 70) { $topContent++ }
            if ($y -gt $bmp.Height - 110) { $bottomContent++ }
          }
        }
      }
      $darkFrac = if ($sampled) { $dark / $sampled } else { 0 }
      $shotOk = ($bmp.Width -gt 400) -and ($bmp.Height -gt 300) -and
        ($colors.Count -ge 20) -and ($accentBlue -ge 30) -and ($greenResidue -le 5) -and ($light -ge 30) -and
        ($darkFrac -gt 0.3) -and ($darkFrac -lt 0.98) -and
        ($topContent -ge 20) -and ($bottomContent -ge 20)
      Write-Host "[ci-selftest] screenshot $($bmp.Width)x$($bmp.Height) colors=$($colors.Count) accent=$accentBlue greenResidue=$greenResidue light=$light darkFrac=$([math]::Round($darkFrac,3)) top=$topContent bottom=$bottomContent ok=$shotOk"
      $bmp.Dispose()
      Copy-Item $shotPng 'ci-smoke.png' -Force
    }
    # player.log must carry perf/fps diagnostics
    $logOk = $false
    $dataDir = Join-Path (Split-Path $pkgExe.FullName) 'data'
    $playerLog = Join-Path $dataDir 'logs/player.log'
    if (Test-Path $playerLog) {
      $logText = Get-Content $playerLog -Raw
      $logOk = ($logText -match 'perf fps=') -and ($logText -match 'firstFrameMs=')
      # Cold-open serial-wait gate: click -> native loadCall must
      # not serialize preload+plugin load+init (user log 4.1s on a
      # slow machine; CI is fast, ceiling catches regressions
      # where preload starts late again).
      $loadCallMs = -1
      if ($logText -match 'loadCallAt=(\d+)ms') { $loadCallMs = [int]$Matches[1] }
      Write-Host "[ci-selftest] player.log perf=$logOk loadCallAt=${loadCallMs}ms bytes=$($logText.Length)"
      $logOk = $logOk -and ($loadCallMs -ge 0) -and ($loadCallMs -lt 10000)
    } else { Write-Host "[ci-selftest] player.log missing at $playerLog" }
    # 恢复上一次待播 (user 2027-01-01 18:43): relaunch with NO
    # argv file; the last video must restore PAUSED (not
    # auto-play) and start only when play is pressed
    # (TYT_CI_AUTOPLAY short self-test).
    $autoOk = $false
    if ($exitCode -eq 0) {
      $result2 = Join-Path $env:TEMP 'ci-autoplay-result.json'
      Remove-Item $result2 -Force -ErrorAction SilentlyContinue
      $psi3 = New-Object System.Diagnostics.ProcessStartInfo
      $psi3.FileName = $pkgExe.FullName
      $psi3.UseShellExecute = $false
      $psi3.EnvironmentVariables['TYT_CI_SELFTEST'] = '1'
      $psi3.EnvironmentVariables['TYT_CI_AUTOPLAY'] = '1'
      $psi3.EnvironmentVariables['TYT_CI_RESULT'] = $result2
      $psi3.EnvironmentVariables['TYT_NULL_AUDIO'] = '1'
      $ap2 = [System.Diagnostics.Process]::Start($psi3)
      if (-not $ap2.WaitForExit(90000)) { try { $ap2.Kill() } catch {}; Write-Host '[ci-selftest] restore timeout' }
      $json2 = if (Test-Path $result2) { Get-Content $result2 -Raw } else { '' }
      Write-Host "[ci-selftest] restore exit=$($ap2.ExitCode) result=$json2"
      $autoOk = [bool]($ap2.ExitCode -eq 0 -and ($json2 -match 'restore-last:ok'))
      Start-Sleep -Seconds 2
      if (Get-Process -Name 'tyt-player' -ErrorAction SilentlyContinue) { $autoOk = $false }
    }
    $results['app-host'] = [bool]($exitCode -eq 0 -and -not $residual -and $shotOk -and $logOk -and $autoOk -and ($json -match '"ok": true'))
  } catch { Write-Host "[ci-selftest] app-host error: $($_.Exception.Message)" }
}
Write-Host "[ci-selftest] app-host: $(if ($results['app-host']) {'PASS'} else {'FAIL'})"

# --- 3) static identity / single kernel / keep data ---
$pkg = Get-Content 'package.json' -Raw
$ctl = Get-Content 'src/main/player/PlayerController.ts' -Raw
$app = Get-Content 'src/renderer/App.tsx' -Raw
$nsh = Get-Content 'build/installer.nsh' -Raw
$identityOk = ($pkg -match '"productName": "tyt') -and ($pkg -match '"executableName": "tyt-player"') -and
  ($app -match 'tyt') -and ($ctl -match "profile = 'ijkplayer'") -and
  ($ctl -notmatch '(?i)exoplayer|shaka') -and ($pkg -notmatch 'hls\.js|mpegts') -and
  ($nsh -match 'StrCmp \$R5 "data"') -and ($pkg -match '"deleteAppDataOnUninstall": false') -and
  ($pkg -match '"bik"') -and ($pkg -match '"dsf"') -and ($pkg -match '"rmvb"') -and
  [bool]$nodePkg
$separateExe = Get-ChildItem -Path 'release*' -Recurse -Filter 'ijkplayer-live.exe' -ErrorAction SilentlyContinue | Select-Object -First 1
$results['identity'] = [bool]($identityOk -and -not $separateExe)
Write-Host "[ci-selftest] identity/single-kernel/keep-data: $(if ($results['identity']) {'PASS'} else {'FAIL'}) separateExe=$([bool]$separateExe)"

Write-Host '[ci-selftest] ===== SUMMARY ====='
$allOk = $true
foreach ($k in $results.Keys) {
  Write-Host "[ci-selftest] $k`: $(if ($results[$k]) {'PASS'} else {'FAIL'})"
  if (-not $results[$k]) { $allOk = $false }
}
if (-not $allOk) { Write-Host '[ci-selftest] OVERALL FAIL'; exit 1 }
Write-Host '[ci-selftest] OVERALL PASS'
exit 0
