# Desktop architecture

## Web and Electron

[ZenStream Web](https://github.com/Loco-CTO/zenstream) owns the renderer. Development loads a sibling checkout and packaged builds use the standalone files assembled by [electron-builder.cjs](../electron-builder.cjs). The [main process](../src/main.cjs) starts Web and the loopback [gateway](../src/gateway.cjs). The gateway routes interface requests to Web and API requests to the selected Orchestrator. Next.js hot reload is limited to development.

The [preload bridge](../src/preload.cjs) exposes Desktop capabilities through `window.zenstreamDesktop`. Web checks for the relevant capability before displaying native controls. Validate the calling window in the main process and keep filesystem access there.

Switching servers keeps the selector visible while a replacement window loads in the selected server’s Electron partition. The app saves the new selection after the replacement renders. If it cannot load, the selector keeps the previous server so the user can retry.

## Offline playback

[Downloads](../src/downloads.cjs) manages transfers and progress synchronization. The [store](../src/store.cjs) tracks saved media in SQLite. The local media protocol serves video, music and subtitles from disk, including byte ranges for seeking. [Folder management](../src/download-folder.cjs) handles changes to storage locations.

Check [download recovery](../test/downloads.test.cjs), [folder moves](../test/download-folder.test.cjs) and [server isolation](../test/server-address.test.cjs) when changing local data handling.

An established account and server scope remains available for local playback when online credentials expire or a refresh is rejected. New download transfers require validated online access. Explicit logout, a verified identity change, or an Orchestrator revocation for the matching account and server locks the local scope while retaining downloaded files. A disconnected client can enforce revocations it has already observed. The local media protocol checks the active scope on file requests.

Native sign-in registers a persistent Desktop device ID scoped to the selected server address. An existing download profile keeps its original sync ID, sequence, and pending operations. When Orchestrator advertises Desktop sync continuity, a complete acknowledgement leaves only its receipt ID, sequence, and proof in the matching profile. Desktop can register the existing queue with that proof after it drains, including after restart. A profile whose earlier client discarded its last receipt can register after a new playback operation has been acknowledged. Registration does not initiate account transfer.

Account transfer staging runs in the main process. The source signs in and confirms staging first, then the destination confirms using its own live session on the same installation. SQLite records the local inventory, both drained cursors and the stage secret before the first request. While staged, playback can still open authorized files, but writes to download inventory and local progress wait for completion or confirmed cancellation or expiry. On destination sign-in, Desktop checks the device-specific committed result against the stage and reuses the SQLite ownership transaction. A receipt remains available after a crash between the local ownership write and clearing the stage.

## Diagnostics

The [diagnostics writer](../src/diagnostics.cjs) runs in Electron and accepts a fixed vocabulary of events and fields. The renderer reports playback and exception categories without passing error messages, media identifiers, headers or URLs. Native download events correlate an active scope with a random runtime identifier. The export reads the bounded local logs through the same field restrictions.

## Native controls

The [PiP window](../src/picture-in-picture.cjs), [taskbar controls](../src/taskbar-playback.cjs) and [background services](../src/background.cjs) connect the shared player to Windows. Check the main window and PiP separately when changing keyboard focus or playback ownership.

On Windows, [PiP topmost recovery](../src/windows-pip-topmost.cjs) checks the native window after position and visibility events. It restores a demoted PiP behind the lowest visible, uncloaked topmost window. When no such window exists, it restores PiP to the ordinary topmost band. The move preserves activation and geometry. Diagnostics record native and Electron state as booleans.
