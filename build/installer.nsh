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
