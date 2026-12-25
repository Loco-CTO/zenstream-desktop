# Desktop architecture

## Web and Electron

[ZenStream Web](https://github.com/Loco-CTO/zenstream) owns the renderer. Development loads a sibling checkout and packaged builds use the standalone files assembled by [electron-builder.cjs](../electron-builder.cjs). The [main process](../src/main.cjs) starts Web and the loopback [gateway](../src/gateway.cjs). The gateway routes interface requests to Web and API requests to the selected Orchestrator. Next.js hot reload is limited to development.

The [preload bridge](../src/preload.cjs) exposes Desktop capabilities through `window.zenstreamDesktop`. Web checks for the relevant capability before displaying native controls. Validate the calling window in the main process and keep filesystem access there.

Switching servers keeps the selector visible while a replacement window loads in the selected server’s Electron partition. The app saves the new selection after the replacement renders. If it cannot load, the selector keeps the previous server so the user can retry.

## Offline playback

[Downloads](../src/downloads.cjs) manages transfers and progress synchronization. The [store](../src/store.cjs) tracks saved media in SQLite. The local media protocol serves video, music and subtitles from disk, including byte ranges for seeking. [Folder management](../src/download-folder.cjs) handles changes to storage locations.

Check [download recovery](../test/downloads.test.cjs), [folder moves](../test/download-folder.test.cjs) and [server isolation](../test/server-address.test.cjs) when changing local data handling.

## Native controls

The [PiP window](../src/picture-in-picture.cjs), [taskbar controls](../src/taskbar-playback.cjs) and [background services](../src/background.cjs) connect the shared player to Windows. Check the main window and PiP separately when changing keyboard focus or playback ownership.
