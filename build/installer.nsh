; build/installer.nsh - tyt player NSIS fragment (ASCII only).
;
; Install dir defaults to ...\tyt-player (exe tyt-player.exe), while
; the display/product name is the Chinese app name. If a previous
; install location exists in the registry, keep it (upgrade in place).
;
; User data MUST survive BOTH upgrade AND full uninstall: history,
; playlist, prefs and logs live in "<installDir>/data" (fallback
; %APPDATA%/tyt-player, deleteAppDataOnUninstall=false keeps it).
; electron-builder's default removal moves EVERYTHING under $INSTDIR
; on update and RMDir /r on uninstall; this macro keeps top-level
; "data" untouched and removes only program files.
!macro customInit
  StrCpy $R0 ""
  !ifdef APP_ID
    ReadRegStr $R0 HKCU "Software\${APP_ID}" "InstallLocation"
  !endif
  ${if} $R0 == ""
    StrCpy $INSTDIR "$LOCALAPPDATA\Programs\tyt-player"
  ${else}
    StrCpy $INSTDIR $R0
  ${endif}
!macroend

; Desktop icon must actually change on upgrade (user 2026-12-30
; 21:09: desktop icon did not change). electron-builder
; recreates shortcuts with IconLocation = "$appExe,0", but
; Windows caches icons by exe path, so replacing the exe in
; place keeps serving the OLD icon on desktop/start/taskbar
; despite SHChangeNotify. Fix: ship the icon as a real file
; resources\app-icon.ico (extraResources, a path that never
; held the old icon, so no cache hit) and recreate existing
; shortcuts pointing at it. Only shortcuts that already exist
; are recreated, so a user-deleted desktop shortcut stays
; deleted on upgrade. If the icon artwork changes again,
; rename app-icon.ico (e.g. app-icon2.ico) to bust the cache.
!macro customInstall
  ${if} ${FileExists} "$newDesktopLink"
    Delete "$newDesktopLink"
    CreateShortCut "$newDesktopLink" "$appExe" "" "$INSTDIR\resources\app-icon.ico" 0 "" "" "${APP_DESCRIPTION}"
    ClearErrors
    WinShell::SetLnkAUMI "$newDesktopLink" "${APP_ID}"
  ${endif}
  ${if} ${FileExists} "$newStartMenuLink"
    Delete "$newStartMenuLink"
    CreateShortCut "$newStartMenuLink" "$appExe" "" "$INSTDIR\resources\app-icon.ico" 0 "" "" "${APP_DESCRIPTION}"
    ClearErrors
    WinShell::SetLnkAUMI "$newStartMenuLink" "${APP_ID}"
  ${endif}
  StrCpy $R6 "$APPDATA\Microsoft\Internet Explorer\Quick Launch\User Pinned\TaskBar\${SHORTCUT_NAME}.lnk"
  ${if} ${FileExists} "$R6"
    Delete "$R6"
    CreateShortCut "$R6" "$appExe" "" "$INSTDIR\resources\app-icon.ico" 0 "" "" "${APP_DESCRIPTION}"
    ClearErrors
    WinShell::SetLnkAUMI "$R6" "${APP_ID}"
  ${endif}
  ; SHCNE_ASSOCCHANGED: refresh shell icon/association cache.
  System::Call 'Shell32::SHChangeNotify(i 0x8000000, i 0, i 0, i 0)'
!macroend

!macro customRemoveFiles
  CreateDirectory "$PLUGINSDIR\old-install"
  FindFirst $R4 $R5 "$INSTDIR\*.*"
  tytClearLoop:
    StrCmp $R5 "" tytClearDone
    StrCmp $R5 "." tytClearNext
    StrCmp $R5 ".." tytClearNext
    StrCmp $R5 "data" tytClearNext
    IfFileExists "$INSTDIR\$R5\*.*" tytClearDir tytClearFile
  tytClearDir:
    Push "\$R5"
    Call un.atomicRMDir
    Pop $R0
    ${if} $R0 != 0
      RMDir /r "$INSTDIR\$R5"
    ${endif}
    Goto tytClearNext
  tytClearFile:
    ClearErrors
    Rename "$INSTDIR\$R5" "$PLUGINSDIR\old-install\$R5"
    IfErrors 0 tytClearNext
    Delete "$INSTDIR\$R5"
    RMDir "$INSTDIR\$R5"
    Goto tytClearNext
  tytClearNext:
    FindNext $R4 $R5
    Goto tytClearLoop
  tytClearDone:
  FindClose $R4
  ; Non-recursive: removes install dir only if no data remains.
  RMDir "$INSTDIR"
!macroend
