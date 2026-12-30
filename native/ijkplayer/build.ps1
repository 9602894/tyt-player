$ErrorActionPreference = 'Stop'
$root = Resolve-Path "$PSScriptRoot/../.."
$outDir = Join-Path $root 'resources/ijkplayer'
New-Item -ItemType Directory -Force $outDir | Out-Null
# FFmpeg dev-shared (headers + import libs + DLLs) from gyan.dev
$ffDir = Join-Path $root 'ffmpeg-dev'
if (-not (Test-Path (Join-Path $ffDir 'include/libavformat/avformat.h'))) {
  Invoke-WebRequest "https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-full-shared.7z" -OutFile (Join-Path $root 'ffmpeg-dev.7z')
  7z x (Join-Path $root 'ffmpeg-dev.7z') -o"$root/ffmpeg-dev-extract" -y | Out-Null
  $inc = Get-ChildItem "$root/ffmpeg-dev-extract" -Recurse -Directory -Filter include | Select-Object -First 1
  if (-not $inc) { throw "ffmpeg dev include not found" }
  $srcRoot = $inc.Parent.FullName
  New-Item -ItemType Directory -Force $ffDir | Out-Null
  Copy-Item "$srcRoot/include" $ffDir -Recurse -Force
  Copy-Item "$srcRoot/lib" $ffDir -Recurse -Force
  Copy-Item "$srcRoot/bin" $ffDir -Recurse -Force
  Remove-Item (Join-Path $root 'ffmpeg-dev.7z') -Force -ErrorAction SilentlyContinue
  Remove-Item "$root/ffmpeg-dev-extract" -Recurse -Force -ErrorAction SilentlyContinue
}
$vswhere = "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe"
$vs = & $vswhere -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
if (-not $vs) { throw 'Visual Studio VC tools not found' }
$vcvars = Join-Path $vs 'VC\Auxiliary\Build\vcvars64.bat'
$src = Join-Path $PSScriptRoot 'ijkplayer_live.cpp'
# Electron N-API addon (.node) loaded in-process by the main process;
# /MD dynamic CRT to match Electron (cl default /MT static CRT in an
# addon mixes heaps/thread-locals with the host process).
# NO separate ijkplayer-live.exe process (user requirement). Headers +
# node.lib come from the Electron headers distribution matching the
# electron version in package.json.
$pkg = Get-Content (Join-Path $root 'package.json') -Raw | ConvertFrom-Json
$electronVer = ($pkg.devDependencies.electron -replace '^[^0-9]*','')
$hdrDir = Join-Path $root 'electron-headers'
if (-not (Get-ChildItem $hdrDir -Recurse -Filter 'node_api.h' -ErrorAction SilentlyContinue)) {
  # Verified structure: headers tarball contains only node_headers/include/node/*.h
  # (no node.lib); the import lib is a separate win-x64/node.lib file.
  $hdrUrl = "https://artifacts.electronjs.org/headers/dist/v$electronVer/node-v$electronVer-headers.tar.gz"
  Write-Host "downloading electron headers $hdrUrl"
  Invoke-WebRequest $hdrUrl -OutFile (Join-Path $root 'electron-headers.tar.gz')
  New-Item -ItemType Directory -Force $hdrDir | Out-Null
  tar -xzf (Join-Path $root 'electron-headers.tar.gz') -C $hdrDir
  Remove-Item (Join-Path $root 'electron-headers.tar.gz') -Force -ErrorAction SilentlyContinue
}
if (-not (Get-ChildItem $hdrDir -Recurse -Filter 'node.lib' -ErrorAction SilentlyContinue)) {
  $libUrl = "https://artifacts.electronjs.org/headers/dist/v$electronVer/win-x64/node.lib"
  Write-Host "downloading electron node.lib $libUrl"
  New-Item -ItemType Directory -Force (Join-Path $hdrDir 'win-x64') | Out-Null
  Invoke-WebRequest $libUrl -OutFile (Join-Path $hdrDir 'win-x64/node.lib')
}
$nodeApiH = Get-ChildItem $hdrDir -Recurse -Filter 'node_api.h' | Select-Object -First 1
$nodeLib = Get-ChildItem $hdrDir -Recurse -Filter 'node.lib' | Select-Object -First 1
if (-not $nodeApiH -or -not $nodeLib) { throw 'electron headers incomplete (node_api.h/node.lib)' }
$nodeInc = $nodeApiH.DirectoryName
$nodeLibDir = $nodeLib.DirectoryName
$addon = Join-Path $outDir 'ijkplayer-live.node'
Remove-Item (Join-Path $outDir 'ijkplayer-live.exe') -Force -ErrorAction SilentlyContinue
$inc = Join-Path $ffDir 'include'; $lib = Join-Path $ffDir 'lib'
# Delay-load FFmpeg DLLs: require() must not die in the loader before
# napi Init can AddDllDirectory(own dir) and log.
$ffDlls = Get-ChildItem (Join-Path $ffDir 'bin/*.dll') | ForEach-Object { $_.Name }
Write-Host "ffmpeg dlls: $($ffDlls -join ',')"
$delayArgs = ($ffDlls | Where-Object { $_ -match '^(avformat|avcodec|avutil|swresample|swscale)-' } | ForEach-Object { "/DELAYLOAD:$_" }) -join ' '
Write-Host "delayload: $delayArgs"
# Electron node.lib imports napi_* from "node.exe" (verified: strings
# node.lib -> node.exe). Host is renamed winbox-pro4.exe, so the loader
# bound napi_* to a foreign node.exe on PATH: get_version ok,
# napi_create_function AV inside node.exe, empty exports. node-gyp's
# standard fix: /DELAYLOAD:node.exe + win_delay_load_hook returning
# GetModuleHandle(NULL) (the Electron host exporting napi_*).
$hookSrc = Join-Path $PSScriptRoot 'win_delay_load_hook.cc'
cmd /c "`"$vcvars`" && cl /nologo /O2 /MD /EHsc /std:c++17 /LD /DNODE_GYP_MODULE_NAME=ijkplayer_live /I`"$inc`" /I`"$nodeInc`" /Fe:`"$addon`" `"$src`" `"$hookSrc`" /link /LIBPATH:`"$lib`" /LIBPATH:`"$nodeLibDir`" node.lib avformat.lib avcodec.lib avutil.lib swresample.lib swscale.lib user32.lib gdi32.lib ole32.lib winmm.lib dwmapi.lib d3d11.lib dxgi.lib delayimp.lib /DELAYLOAD:node.exe $delayArgs"
if ($LASTEXITCODE -ne 0) { throw "cl failed $LASTEXITCODE" }
# Only ship DLLs the addon actually links (avformat/avcodec/avutil/
# swresample/swscale). Copying every bin/*.dll shipped avfilter
# (103MB) + avdevice unused; user machine took ~14s in the loader
# (AV scan) before DllMain on first live click (live.log 9d01755).
Get-ChildItem (Join-Path $ffDir 'bin/*.dll') | Where-Object { $_.Name -match '^(avformat|avcodec|avutil|swresample|swscale)-' } | Copy-Item -Destination $outDir -Force
Remove-Item (Join-Path $outDir 'avfilter-*.dll'),(Join-Path $outDir 'avdevice-*.dll') -Force -ErrorAction SilentlyContinue
if (-not (Test-Path $addon)) { throw 'ijkplayer-live.node missing after build' }
if (Test-Path (Join-Path $outDir 'ijkplayer-live.exe')) { throw 'ijkplayer-live.exe must not exist (in-process addon only)' }
Write-Host "ijkplayer addon built: $addon"
cmd /c "`"$vcvars`" && dumpbin /dependents `"$addon`""
$exportsOut = cmd /c "`"$vcvars`" && dumpbin /exports `"$addon`""
$exportsOut | Write-Host
if (-not ($exportsOut -match 'napi_register_module_v1')) { throw 'ijkplayer-live.node missing napi_register_module_v1 export (context-aware registration)' }
Get-ChildItem $outDir | Select-Object Name, Length | Format-Table -AutoSize
