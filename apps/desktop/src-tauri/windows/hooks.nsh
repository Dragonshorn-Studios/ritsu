; NSIS hooks merged into the Tauri-generated installer.
;
; The app registers itself as a native messaging host for Chrome and Firefox
; on every start (HKCU only, so no installer involvement is needed). Remove
; those keys when the app is uninstalled, or the browsers would keep trying
; to launch an exe that no longer exists.
!macro NSIS_HOOK_POSTUNINSTALL
  DeleteRegKey HKCU "Software\Google\Chrome\NativeMessagingHosts\info.dragonshorn.ritsu.host"
  DeleteRegKey HKCU "Software\Mozilla\NativeMessagingHosts\info.dragonshorn.ritsu.host"
!macroend
