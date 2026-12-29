!ifndef BUILD_UNINSTALLER
  !define ZENSTREAM_SETUP_LAUNCH_HKCU 10
  !define ZENSTREAM_SETUP_LAUNCH_HKLM 11
  !macro preInit
    ${StdUtils.TestParameter} $0 "zenstream-extract-update"
    ${If} $0 == "true"
      ${IfNot} ${FileExists} "$EXEDIR\.zenstream-update-staging"
        SetErrorLevel 2
        Quit
      ${EndIf}
      SetSilent silent
      StrCpy $1 "$EXEDIR\app-payload"
      Call ZenStreamExtractPayload
      SetErrorLevel 0
      Quit
    ${EndIf}
    ${If} ${FileExists} "$EXEDIR\.zenstream-update-staging"
      SetErrorLevel 2
      Quit
    ${EndIf}
    IfSilent ZenStreamSilentInstall
      SetSilent silent
      InitPluginsDir
      StrCpy $1 "$PLUGINSDIR\setup-ui"
      Call ZenStreamExtractPayload
      ; The installer engine identifies running Desktop apps by executable name.
      ; The temporary setup frontend must have a distinct name.
      Rename "$1\${APP_EXECUTABLE_FILENAME}" "$1\ZenStreamSetupUI.exe"
      ClearErrors
      ExecWait '"$1\ZenStreamSetupUI.exe" --zenstream-setup-ui "$EXEPATH"' $2
      IfErrors 0 +2
        StrCpy $2 2
      SetOutPath "$TEMP"
      ; Launch only after the setup UI has exited and released its files.
      ${If} $2 == ${ZENSTREAM_SETUP_LAUNCH_HKCU}
      ${OrIf} $2 == ${ZENSTREAM_SETUP_LAUNCH_HKLM}
        SetRegView 64
        ClearErrors
        ${If} $2 == ${ZENSTREAM_SETUP_LAUNCH_HKCU}
          ReadRegStr $R8 HKCU "${INSTALL_REGISTRY_KEY}" "InstallLocation"
        ${Else}
          ReadRegStr $R8 HKLM "${INSTALL_REGISTRY_KEY}" "InstallLocation"
        ${EndIf}
        IfErrors ZenStreamSetupLaunchFailed
        ${If} $R8 == ""
          Goto ZenStreamSetupLaunchFailed
        ${EndIf}
        ${IfNot} ${FileExists} "$R8\${APP_EXECUTABLE_FILENAME}"
          Goto ZenStreamSetupLaunchFailed
        ${EndIf}
        ClearErrors
        SetOutPath "$R8"
        IfErrors ZenStreamSetupLaunchFailed
        Exec '"$R8\${APP_EXECUTABLE_FILENAME}"'
        IfErrors ZenStreamSetupLaunchFailed
        SetOutPath "$TEMP"
        StrCpy $2 0
      ${EndIf}
      SetErrorLevel $2
      Quit
    ZenStreamSetupLaunchFailed:
      SetOutPath "$TEMP"
      MessageBox MB_OK|MB_ICONEXCLAMATION "Setup could not launch ZenStream. Open it from the Start menu." /SD IDOK
      SetErrorLevel 2
      Quit
    ZenStreamSilentInstall:
      ; A managed silent install must not start while the standalone updater owns the tree.
      ReadEnvStr $R8 "APPDATA"
      ClearErrors
      FileOpen $R9 "$R8\zenstream-desktop\updates\active" r
      IfErrors ZenStreamEngineReady
      FileRead $R9 $R8
      FileClose $R9
      StrLen $R8 $R8
      ${If} $R8 == 32
        SetErrorLevel 2
        Quit
      ${EndIf}
    ZenStreamEngineReady:
  !macroend

  !macro customHeader
    Function ZenStreamExtractPayload
      ; Exclusive creation prevents an extraction from overwriting existing data.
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
        IfErrors 0 ZenStreamPayloadReady
      ${EndIf}
      SetErrorLevel 2
      Quit
    ZenStreamPayloadReady:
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
