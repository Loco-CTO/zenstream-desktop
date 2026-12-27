!macro customWelcomePage
  !insertmacro skipPageIfUpdated
  !define MUI_WELCOMEPAGE_TITLE "ZenStream Desktop Setup"
  !define MUI_WELCOMEPAGE_TEXT "Install ZenStream Desktop ${VERSION} to connect to your server, stream your library, and play saved downloads.$\r$\n$\r$\nSelect Next to review the installation."
  !insertmacro MUI_PAGE_WELCOME
!macroend

!ifndef BUILD_UNINSTALLER
  !macro customInstallMode
    ${If} $hasPerUserInstallation == "1"
    ${AndIf} $hasPerMachineInstallation == "0"
      StrCpy $isForceCurrentInstall "1"
    ${ElseIf} $hasPerMachineInstallation == "1"
    ${AndIf} $hasPerUserInstallation == "0"
      StrCpy $isForceMachineInstall "1"
    ${EndIf}
  !macroend
!endif

!macro customPageAfterChangeDir
  Page custom ZenStreamReviewSetup

  Function ZenStreamReviewSetup
    ${If} ${isUpdated}
      Abort
    ${EndIf}
    !insertmacro MUI_HEADER_TEXT "Review installation" "Confirm the destination for ZenStream Desktop ${VERSION}."
    nsDialogs::Create 1018
    Pop $0
    ${If} $0 == error
      Abort
    ${EndIf}
    ${If} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
      ${NSD_CreateLabel} 0 0 100% 24u "Existing installation detected. Setup will replace the application files at this destination."
    ${Else}
      ${NSD_CreateLabel} 0 0 100% 24u "Setup will install ZenStream Desktop at the following destination."
    ${EndIf}
    Pop $0
    ${NSD_CreateLabel} 0 34u 100% 24u "$INSTDIR"
    Pop $0
    ${NSD_CreateLabel} 0 65u 100% 24u "Your profile, server settings, and downloaded media are stored separately."
    Pop $0
    nsDialogs::Show
  FunctionEnd
!macroend

!macro customFinishPage
  Function ZenStreamLaunchInstalledApp
    StrCpy $1 ""
    ${If} ${isUpdated}
      StrCpy $1 "--updated"
    ${EndIf}
    ${StdUtils.ExecShellAsUser} $0 "$launchLink" "open" "$1"
  FunctionEnd

  !define MUI_FINISHPAGE_TITLE "ZenStream Desktop is ready"
  !define MUI_FINISHPAGE_TEXT "ZenStream Desktop ${VERSION} was installed successfully."
  !define MUI_FINISHPAGE_RUN
  !define MUI_FINISHPAGE_RUN_TEXT "Launch ZenStream Desktop"
  !define MUI_FINISHPAGE_RUN_FUNCTION "ZenStreamLaunchInstalledApp"
  !insertmacro MUI_PAGE_FINISH
!macroend
