; NSIS hooks merged into the Tauri-generated installer.
;
; The app registers itself as a native messaging host for Chrome and Firefox
; on every start (HKCU only, so no installer involvement is needed). Remove
; those keys when the app is uninstalled, or the browsers would keep trying
; to launch an exe that no longer exists.
;
; Tauri installs for the current user into $LOCALAPPDATA\<product name>,
; which is also where the app keeps the engine it downloaded, its logs and
; the host manifests (see ritsu_core::paths). The uninstaller takes away only
; the files it installed, so those folders are removed here. All of it comes
; back when it is needed; the settings and the queue live under %APPDATA% and
; stay.
!macro NSIS_HOOK_POSTUNINSTALL
  DeleteRegKey HKCU "Software\Google\Chrome\NativeMessagingHosts\info.dragonshorn.ritsu.host"
  DeleteRegKey HKCU "Software\Mozilla\NativeMessagingHosts\info.dragonshorn.ritsu.host"
  RMDir /r "$LOCALAPPDATA\${PRODUCTNAME}\engine"
  RMDir /r "$LOCALAPPDATA\${PRODUCTNAME}\logs"
  RMDir /r "$LOCALAPPDATA\${PRODUCTNAME}\native-host"
  ; Without a recursive flag: only goes when nothing else is left in it.
  RMDir "$LOCALAPPDATA\${PRODUCTNAME}"
!macroend
