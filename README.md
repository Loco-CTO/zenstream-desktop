<div align="center">
  <a href="./assets/icon.png">
    <img src="./assets/icon.png" alt="ZenStream Desktop" width="120" height="120">
  </a>
  <h1 align="center">ZenStream Desktop</h1>
  <p align="center">
    A Windows client for <a href="https://zenstream.dev/">ZenStream</a> with offline playback and native media controls.
    <br />
    <br />
    <a href="https://github.com/Loco-CTO/zenstream-desktop/issues">Submit Issues</a>
    ·
    <a href="https://zenstream.dev/download/desktop/">Releases</a> · <a href="https://zenstream.dev/docs/">Documentation</a>
  </p>
</div>

<div align="center">

[![GitHub Forks](https://img.shields.io/github/forks/Loco-CTO/zenstream-desktop.svg?style=for-the-badge)](https://github.com/Loco-CTO/zenstream-desktop)
[![GitHub Stars](https://img.shields.io/github/stars/Loco-CTO/zenstream-desktop.svg?style=for-the-badge)](https://github.com/Loco-CTO/zenstream-desktop)
[![License](https://img.shields.io/github/license/Loco-CTO/zenstream-desktop.svg?style=for-the-badge)](https://github.com/Loco-CTO/zenstream-desktop/blob/main/LICENSE)
[![Github Watchers](https://img.shields.io/github/watchers/Loco-CTO/zenstream-desktop.svg?style=for-the-badge)](https://github.com/Loco-CTO/zenstream-desktop)

</div>

## How it fits together

ZenStream Desktop runs the [Web client](https://github.com/Loco-CTO/zenstream) in Electron. It adds a floating picture-in-picture window, offline playback, Windows media controls and optional background operation.

- [Orchestrator](https://github.com/Loco-CTO/zenstream-orchestrator) serves your library, prepares downloads and synchronizes playback progress.
- [Web](https://github.com/Loco-CTO/zenstream) owns the shared interface, video and music players, keyboard shortcuts and settings. The Windows installer bundles a specific Web revision.
- [Mobile](https://github.com/Loco-CTO/zenstream-mobile) is the Android client for the same server.

## Configuration

Enter your Orchestrator address the first time you open Desktop. Choose **Change server** on the sign-in screen or in the profile menu to add, rename, switch or forget an address. Forgetting a shortcut keeps the session and downloads. Sign out separately to end that session.

| Setting                   | Behavior                                                                                                                                                                                  |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Settings → Desktop**    | Enable background operation to keep playback running in the Windows tray after closing the window. Choose **Quit** from the tray to stop Desktop. Background operation is off by default. |
| **Discord Rich Presence** | Enter a public Discord application ID and opt in to share the current title and activity with the local Discord client. This applies across servers. Pausing or stopping clears presence. |
| **Download settings**     | Choose a folder, a device-wide storage limit and how many unwatched episodes to fetch for followed series. By default, Desktop keeps all episodes and follows future releases.            |

### Development environment

| Variable                      | Purpose                                                                                                                |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `ZENSTREAM_ORCHESTRATOR_URL`  | Preconfigure a server address. A saved choice takes precedence.                                                        |
| `ZENSTREAM_WEB_DIR`           | Select a Web checkout for development or packaging. During development you can also supply a standalone Web directory. |
| `ZENSTREAM_DESKTOP_USER_DATA` | Use an isolated profile for testing without changing your usual sessions and downloads.                                |
| `ZENSTREAM_DISCORD_CLIENT_ID` | Supply a default public Discord application ID. Sharing still requires opt-in.                                         |

## Quick start

1. Start [ZenStream Orchestrator](https://github.com/Loco-CTO/zenstream-orchestrator#quick-start) or get the address of an existing server.
2. When a Windows x64 installer is available, download it from [Desktop releases](https://zenstream.dev/download/desktop/). For an unreleased build, follow the source setup below.
3. Open Desktop, enter the server address, select **Connect** and sign in.
4. Play a video or music track. Press **Shift + ?** with the player focused to see the available shortcuts.
5. To watch offline, select **Download** on a title and wait for it to appear in **Downloads → Saved**.

## Deployment

The Windows app includes the Web renderer. Users only need the installer and access to an Orchestrator server for online features.

### Run from source

Use Windows x64, Node.js 24, npm and the pnpm version declared in Web's `package.json`. Keep the two checkouts side by side. Run the following from their parent directory in PowerShell.

```powershell
git clone https://github.com/Loco-CTO/zenstream.git
git clone https://github.com/Loco-CTO/zenstream-desktop.git
Set-Location zenstream
pnpm install --frozen-lockfile
Set-Location ../zenstream-desktop
npm ci
npm start
```

Desktop starts the sibling Web development server with hot reload. Use a Web revision containing `lib/desktop-downloads.ts`. While [the initial integration](https://github.com/Loco-CTO/zenstream/pull/301) is pending, clone Web with `--branch feat-shared-web-renderer`.

## Development checks

Run these in the Desktop checkout after installing both projects' dependencies.

| Command            | What it checks                                                                                |
| ------------------ | --------------------------------------------------------------------------------------------- |
| `npm test`         | Downloads, offline playback, server switching, native controls, updates and release selection |
| `npm run dist:win` | Compiles a clean Web revision and builds the Windows x64 installer in `dist/`                 |
| `npm run smoke`    | Launches the unpacked app with an isolated profile and verifies both bundled revisions        |

For faster local packaging, use `npm run dist:win -- --dir` before the smoke test. Packaging checks Web against `origin/main` by default. To test paired branches, set `$env:ZENSTREAM_WEB_SHA = git -C ../zenstream rev-parse HEAD` in the current PowerShell session. Both checkouts must be clean.

## Developer documentation

- [Contributing](CONTRIBUTING.md) covers reports, validation and cross-repository changes.
- [Architecture](docs/architecture.md) explains the Web renderer, Electron bridge and offline storage.
- [Windows releases](docs/releases.md) covers packaging, signing and update verification.
- [Issue and PR triage](docs/triage.md) lists labels and the metadata sync process.

## Troubleshooting

| Symptom                             | What to check                                                                                                                                                     |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Cannot connect                      | Verify the Orchestrator address and use **Change server** to check the saved destination.                                                                         |
| Download unavailable or interrupted | Confirm the server supports `offline-v1` and can encode the selected media. Reconnect the drive if needed, then choose **Retry** under **Downloads → Transfers**. |
| Moving the download folder          | Choose whether to move existing files for all accounts and servers or keep them in place. A move pauses transfers and needs enough free space for a copy.         |
| A Web change is missing             | Check **Settings → Versions** for the packaged revisions. Installed apps receive Web changes through a Desktop update.                                            |

Use **Settings → Desktop → Diagnostics** to open the logs folder or export a sanitized compressed JSON Lines archive. Diagnostics are also available from download settings while offline. Windows keeps the rolling logs under `%APPDATA%\zenstream-desktop\logs`. They are limited to four 512 KiB files, plus a small fatal-process record, and files older than seven days are removed when logging starts. Verbose logging records extra inventory observations and can be turned off after reproducing a problem.

## Releases

[Desktop releases](https://zenstream.dev/download/desktop/) follow the Web and Orchestrator compatibility line. The first public Windows release is planned for **v1.13.0**. Earlier Desktop builds were for testing.

The [Desktop workflow](.github/workflows/desktop.yml) prepares a draft from a compatible published Web tag or an owner-reviewed Web Preview candidate. Maintainers review the assets before publication. See [Windows releases](docs/releases.md) for details.

## License

Distributed under the [GNU Affero General Public License v3.0 or later](LICENSE).
