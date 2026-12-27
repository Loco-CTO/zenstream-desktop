!macro customWelcomePage
  !insertmacro skipPageIfUpdated
  !define MUI_WELCOMEPAGE_TITLE "ZenStream Desktop Setup"
  !define MUI_WELCOMEPAGE_TEXT "Install ZenStream Desktop ${VERSION} to connect to your server, stream your library, and play saved downloads.$\r$\n$\r$\nSelect Next to review the installation."
  !insertmacro MUI_PAGE_WELCOME
!macroend

!ifndef BUILD_UNINSTALLER
  ; The independent updater can unpack the signed Setup before touching the installed copy.
  ; This path runs before install scope discovery, registration or old-version removal.
  !macro preInit
    ${StdUtils.TestParameter} $0 "zenstream-extract-update"
    ${If} $0 == "true"
      Call ZenStreamExtractUpdate
    ${EndIf}
    ${If} ${FileExists} "$EXEDIR\.zenstream-update-staging"
      SetErrorLevel 2
      Quit
    ${EndIf}
  !macroend

  !macro customHeader
    Function ZenStreamExtractUpdate
      ${IfNot} ${FileExists} "$EXEDIR\.zenstream-update-staging"
        SetErrorLevel 2
        Quit
      ${EndIf}
      SetSilent silent
      StrCpy $1 "$EXEDIR\app-payload"
      ; CreateDirectory alone also succeeds for an existing directory. Use the Win32
      ; exclusive create operation so this switch never overwrites an existing path.
      System::Call 'kernel32::CreateDirectoryW(w r1, p 0) i .r2'
      ${If} $2 == 0
        SetErrorLevel 2
        Quit
      ${EndIf}
      InitPluginsDir
      SetOutPath "$PLUGINSDIR"
      !ifdef COMPRESS
        SetCompress off
      !endif
      !ifdef APP_ARM64
        ${If} ${IsNativeARM64}
          File /oname=zenstream.7z "${APP_ARM64}"
        ${Else}
      !endif
      !ifdef APP_64
        File /oname=zenstream.7z "${APP_64}"
      !else
        SetErrorLevel 2
        Quit
      !endif
      !ifdef APP_ARM64
        ${EndIf}
      !endif
      !ifdef COMPRESS
        SetCompress "${COMPRESS}"
      !endif
      SetOutPath "$1"
      Nsis7z::Extract "$PLUGINSDIR\zenstream.7z"
      Pop $0
      ${If} ${FileExists} "$1\${APP_EXECUTABLE_FILENAME}"
      ${AndIf} ${FileExists} "$1\resources\app.asar"
      ${AndIf} ${FileExists} "$1\resources\web\server.js"
        ClearErrors
        File "/oname=${UNINSTALL_FILENAME}" "${UNINSTALLER_OUT_FILE}"
        IfErrors +3
          SetErrorLevel 0
          Quit
      ${EndIf}
      SetErrorLevel 2
      Quit
    FunctionEnd
  !macroend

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
