# Desktop architecture

## Web and Electron

[ZenStream Web](https://github.com/Loco-CTO/zenstream) owns the renderer. Development loads a sibling checkout and packaged builds use the standalone files assembled by [electron-builder.cjs](../electron-builder.cjs). The [main process](../src/main.cjs) starts Web and the loopback [gateway](../src/gateway.cjs). The gateway routes interface requests to Web and API requests to the selected Orchestrator. Next.js hot reload is limited to development.

The [preload bridge](../src/preload.cjs) exposes Desktop capabilities through `window.zenstreamDesktop`. Web checks for the relevant capability before displaying native controls. Validate the calling window in the main process and keep filesystem access there.

## Offline playback

[Downloads](../src/downloads.cjs) manages transfers and progress synchronization. The [store](../src/store.cjs) tracks saved media in SQLite. The local media protocol serves video, music and subtitles from disk, including byte ranges for seeking. [Folder management](../src/download-folder.cjs) handles changes to storage locations.

Check [download recovery](../test/downloads.test.cjs), [folder moves](../test/download-folder.test.cjs) and [server isolation](../test/server-address.test.cjs) when changing local data handling.

An established account and server scope is retained while the browser refreshes its access token. Download transfers require validated online access. A verified identity change, logout or rejected refresh releases the current scope without removing its data. The local media protocol checks the active scope on file requests.

## Diagnostics

The [diagnostics writer](../src/diagnostics.cjs) runs in Electron and accepts a fixed vocabulary of events and fields. The renderer reports playback and exception categories without passing error messages, media identifiers, headers or URLs. Native download events correlate an active scope with a random runtime identifier. The export reads the bounded local logs through the same field restrictions.

## Native controls

The [PiP window](../src/picture-in-picture.cjs), [taskbar controls](../src/taskbar-playback.cjs) and [background services](../src/background.cjs) connect the shared player to Windows. Check the main window and PiP separately when changing keyboard focus or playback ownership.

On Windows, [PiP topmost recovery](../src/windows-pip-topmost.cjs) checks the native window after position and visibility events. It restores a demoted PiP behind the lowest visible, uncloaked topmost window. When no such window exists, it restores PiP to the ordinary topmost band. The move preserves activation and geometry. Diagnostics record native and Electron state as booleans.
