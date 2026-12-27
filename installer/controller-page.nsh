; Optional page for a payload that supports controller setup. No driver is
; executed by NSIS. This page can only request navigation in the launched UI.
Var GamepadArgs
Var GamepadCheck
!macro GamepadString key ru en
 ; Included before MUI_LANGUAGE defines its constants (Russian / English).
 LangString ${key} 1049 "${ru}"
 LangString ${key} 1033 "${en}"
!macroend
!insertmacro GamepadString GamepadTitle "Играть вместе" "Play together"
!insertmacro GamepadString GamepadSubtitle "Геймпад гостя на этом компьютере" "Guest controller on this computer"
!insertmacro GamepadString GamepadOption "Настроить геймпад XInput при запуске LINK" "Set up an XInput controller when LINK opens"
!insertmacro GamepadString GamepadHint "Драйвер нужен только ведущему для локальной игры с геймпадом гостя. Клавиатура, мышь и просмотр работают без него. Настроить позже можно в «Настройки» → «Геймпады»." "Only hosts using a guest controller for local co-op need the driver. Keyboard, mouse and viewing work without it. You can also open Settings → Controllers later."
!insertmacro GamepadString GamepadConsent "VIIPER и usbip-win2 входят в комплект. Нажмите «Включить XInput» в LINK и подтвердите установку драйвера в Windows. USB-устройства могут ненадолго отключиться. Возможна перезагрузка." "VIIPER and usbip-win2 are included. Choose Enable XInput in LINK and approve the driver installation in Windows. USB devices may disconnect briefly. A restart may be needed."
!insertmacro GamepadString GamepadSafety "Используйте геймпад только в локальных играх без античита." "Use the controller only in offline games without anti-cheat."
!insertmacro GamepadString GamepadLaunch "Запустить LINK и открыть «Геймпады»" "Launch LINK and open Controllers"

Function ControllerPage
 !ifdef LINK_CONTROLLER_SKIP
  Call ${LINK_CONTROLLER_SKIP}
 !endif
 !insertmacro MUI_HEADER_TEXT "$(GamepadTitle)" "$(GamepadSubtitle)"
 nsDialogs::Create 1018
 Pop $0
 ${If} $0 == error
  StrCpy $GamepadArgs ""
  Abort
 ${EndIf}
 ${NSD_CreateCheckbox} 0 0 100% 20u "$(GamepadOption)"
 Pop $GamepadCheck
 ${NSD_Uncheck} $GamepadCheck
 ${If} $GamepadArgs == "--setup-gamepad"
  ${NSD_Check} $GamepadCheck
 ${EndIf}
 ${NSD_CreateLabel} 0 26u 100% 41u "$(GamepadHint)"
 Pop $0
 ${NSD_CreateLabel} 0 72u 100% 52u "$(GamepadConsent)"
 Pop $0
 ${NSD_CreateLabel} 0 130u 100% 19u "$(GamepadSafety)"
 Pop $0
 GetFunctionAddress $0 ControllerLeave
 nsDialogs::OnBack $0
 nsDialogs::Show
FunctionEnd

Function ControllerLeave
 StrCpy $GamepadArgs ""
 ${NSD_GetState} $GamepadCheck $0
 ${If} $0 == ${BST_CHECKED}
  StrCpy $GamepadArgs "--setup-gamepad"
 ${EndIf}
FunctionEnd

!macro ControllerFinish
 ${If} $GamepadArgs == "--setup-gamepad"
  ${NSD_SetText} $mui.FinishPage.Run "$(GamepadLaunch)"
 ${EndIf}
!macroend
