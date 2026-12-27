; User-mode offline archive. No program launch, driver install, registry,
; services, system shortcuts, overwrite, cleanup or elevation. The INI is a
; navigation hint only. The user must start LINK and approve setup in LINK.
Unicode true
RequestExecutionLevel user
ManifestDPIAware true
Name "CRAFTCODE LINK · Portable ${BUILD}"
OutFile "${ARCHIVE}"
InstallDir "$LOCALAPPDATA\CRAFTCODE LINK Kits\${BUILD}"
SetOverwrite off
SetCompressor /SOLID zlib
CRCCheck force
!include "MUI2.nsh"
!include "LogicLib.nsh"
!include "nsDialogs.nsh"
!insertmacro MUI_PAGE_DIRECTORY
!include "controller-page.nsh"
Page custom ControllerPage ControllerLeave
!insertmacro MUI_PAGE_INSTFILES
!define MUI_FINISHPAGE_TITLE "$(KitDone)"
!define MUI_FINISHPAGE_TEXT "$(KitInfo)"
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_LANGUAGE "Russian"
!insertmacro MUI_LANGUAGE "English"
LangString KitDone 1049 "Папка LINK готова"
LangString KitDone 1033 "LINK folder ready"
LangString KitInfo 1049 "Откройте $INSTDIR и запустите CRAFTCODE-LINK.exe. Чтобы настроить геймпад, нажмите «Включить XInput» в LINK и подтвердите установку в Windows."
LangString KitInfo 1033 "Open $INSTDIR and start CRAFTCODE-LINK.exe. For a controller, choose Enable XInput in LINK and approve the installation in Windows."
LangString Fresh 1049 "Выберите новую папку. LINK не заменяет другие сборки."
LangString Fresh 1033 "Choose a new folder. LINK keeps previous builds intact."

Section
  ; Create exactly one fresh directory and never merge into existing files.
  GetFullPathName $1 "$INSTDIR\.."
  CreateDirectory "$1"
  System::Call 'kernel32::CreateDirectoryW(w "$INSTDIR",p 0)i.r0'
  ${If} $0 == 0
    MessageBox MB_OK|MB_ICONEXCLAMATION "$(Fresh)" /SD IDOK
    Abort
  ${EndIf}
  !include "${MANIFEST}"
  ${If} $GamepadArgs == "--setup-gamepad"
    FileOpen $0 "$INSTDIR\resources\gamepad\show-settings.once" w
    FileClose $0
  ${EndIf}
SectionEnd
