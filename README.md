# ZenStream Desktop

ZenStream Web in Electron, with an offline library and downloads from ZenStream Orchestrator.

## How it fits together

The Electron host loads the companion ZenStream Web build through a loopback gateway. The Web checkout needs the companion Desktop integration. Orchestrator supplies the prepared assets and resolves account progress. Desktop owns the local SQLite catalog, media, subtitles, resumable transfers and offline playback.

## Configuration

- Desktop asks for the Orchestrator address on first launch. **Change server** reopens that screen from sign-in or the profile menu.
- `ZENSTREAM_ORCHESTRATOR_URL` can preconfigure the address for development. A choice saved in the app takes precedence.
- `ZENSTREAM_WEB_DIR` points to the companion Web checkout with its dependencies installed, or a directory containing its Next.js standalone build.
- `ZENSTREAM_DESKTOP_USER_DATA` optionally isolates a development profile.

### Desktop preferences

Open Settings → Desktop to keep ZenStream running in the Windows tray when you close the window. Choose Quit from the tray to stop the app. Background operation is off by default.

Discord Rich Presence is optional. Enter a public Discord application ID in Settings → Desktop and turn sharing on. The ID is saved when you enable sharing. A deployment can supply a default with `ZENSTREAM_DISCORD_CLIENT_ID`. No client secret is required. The local Discord desktop client receives the current title and activity type across servers during playback. Pausing or stopping disconnects presence.

Use Change server to add, rename, switch or forget saved addresses. Forgetting a shortcut preserves its downloads and session. Sign out separately on that server to remove account access.

Downloads settings control the folder for new transfers, a device-wide storage limit and the number of unwatched episodes to fetch for followed series. The defaults keep all episodes and follow future releases. When changing folders, choose whether to move existing files for all accounts and servers or keep them in place. Moving pauses transfers and requires enough free space for a copy. When a file is missing or incomplete on a connected drive, try playback and then use Retry in Transfers.

## Quick start

Install the companion Web checkout’s dependencies with `pnpm install`. Set `ZENSTREAM_WEB_DIR` and run `npm ci` followed by `npm start` here. Enter your Orchestrator address, select **Connect**, then sign in. Open a title and select **Download** to save it.

## Deployment

For a standalone Web bundle, copy the Web build's `public` and `.next/static` into its standalone directory. Desktop can load that directory with `ZENSTREAM_WEB_DIR`. The host also looks for a bundle under its Electron resources directory at `web/`.

## Development checks

Run `npm test` to exercise resumable downloads, local byte-range playback, subtitle delivery, restart and checkpoint sync against a loopback fixture.

## Developer documentation

The main process owns authenticated offline requests and the local media protocol. The preload exposes only the Downloads commands and state. The renderer uses the companion Web checkout's UI, including its navigation and media detail pages.

## Troubleshooting

Check that Orchestrator supports the `offline-v1` contract and can encode the selected portable video or audio format. Open **Downloads → Transfers** to recover or cancel a failed download.

## Releases

Desktop uses the ZenStream Orchestrator compatibility line. The initial package targets 1.12.

## License

AGPL-3.0-or-later.
## Windows installer and updates

Use a Windows x64 checkout and a matching production Web build. Build Web
first with standalone output enabled. Set ZENSTREAM_WEB_DIR to the Web
checkout (the parent of .next), run npm ci, npm test, then npm run dist:win.
The installer, blockmap, and latest.yml land in dist. The build never publishes.
The installer includes the standalone server, static files, and Web icon.
It retains the user profile on uninstall.

Development builds without ZENSTREAM_WINDOWS_PUBLISHER are for local testing
and skip online update checks. For a release set ZENSTREAM_WINDOWS_PUBLISHER
to the signing certificate subject common name and provide electron-builder
signing credentials (WIN_CSC_LINK and WIN_CSC_KEY_PASSWORD) through a secret
store. This enables mandatory signing. Verify both the Setup executable and
installed ZenStream.exe with Get-AuthenticodeSignature before distribution.
Confirm the expected publisherName in resources/app-update.yml.

Each compatibility line uses a dedicated public GitHub Releases channel on
Loco-CTO/zenstream-desktop. For 1.12.x, publish the signed installer and
matching blockmap to the windows-1.12 release, then replace latest.yml last.
Keep previous assets available for differential updates. No token ships in
the client, so private release assets cannot serve as this feed. Installed
release builds check on launch and every six hours. Only newer stable patches
on the same major.minor line download. Electron-updater validates the checksum
and Windows publisher and installs on application quit. Changing compatibility
lines requires explicitly installing the newer installer.
