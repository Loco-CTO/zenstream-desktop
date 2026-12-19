# ZenStream Desktop

## Ownership

- Read [the architecture guide](docs/architecture.md) before changing the bridge, storage or window lifecycle.
- Keep shared interface, navigation and player changes in ZenStream Web. Test the paired revisions and link the companion work.
- Preserve server and account isolation. Use an isolated profile for playback or download tests.

## Checks

Follow [the development checks](README.md#development-checks) and [contribution guide](CONTRIBUTING.md). Run the affected Node tests and exercise native window or playback changes inside Electron. For packaging changes, verify both source revisions and the packaged application.

## Documentation

Keep the README section order aligned with the Web, Mobile and Orchestrator repositories. Link focused guides for architecture, troubleshooting and releases. Use the issue forms and PR template in .github. Follow [triage guidance](docs/triage.md) for shared labels, Desktop areas and repository topics.
