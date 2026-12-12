# ZenStream Desktop

ZenStream Web in Electron, with an offline library and downloads from ZenStream Orchestrator.

## How it fits together

The Electron host loads the companion ZenStream Web build through a loopback gateway. The Web checkout needs the companion Desktop integration. Orchestrator supplies the prepared assets and resolves account progress. Desktop owns the local SQLite catalog, media, subtitles, resumable transfers and offline playback.

## Configuration

- Desktop asks for the Orchestrator address on first launch. **Change server** reopens that screen from sign-in or the profile menu.
- `ZENSTREAM_ORCHESTRATOR_URL` can preconfigure the address for development. A choice saved in the app takes precedence.
- `ZENSTREAM_WEB_DIR` points to the companion Web checkout with its dependencies installed, or a directory containing its Next.js standalone build.
- `ZENSTREAM_DESKTOP_USER_DATA` optionally isolates a development profile.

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