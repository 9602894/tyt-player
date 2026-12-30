// Delay-load hook for node.exe imports (same mechanism node-gyp
// generates for Electron native modules).
//
// Electron's node.lib records every napi_* import as coming from
// "node.exe". Our host is the renamed packaged Electron binary
// (winbox-pro4.exe), so without this hook the Windows loader binds
// napi_* to whatever node.exe it finds on PATH (CI: hostedtoolcache
// node.exe; user machine: none/other) -- get_version happened to
// work, napi_create_function AV'd inside that foreign node.exe
// image (VEH module=node.exe), exports came back empty.
//
// With /DELAYLOAD:node.exe + this hook, delay-load resolution for
// node.exe returns the host process module (GetModuleHandle(NULL)),
// which is the Electron binary that actually exports napi_*.
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <delayimp.h>
#include <cstring>

static FARPROC WINAPI delayHook(unsigned dliNotify, PDelayLoadInfo pdli) {
  if (dliNotify == dliNotePreLoadLibrary && pdli && pdli->szDll &&
      _stricmp(pdli->szDll, "node.exe") == 0) {
    return (FARPROC)GetModuleHandleW(nullptr);
  }
  return nullptr;
}

// delayimp.lib calls through this pointer when present.
extern "C" const PfnDliHook __pfnDliNotifyHook2 = delayHook;
