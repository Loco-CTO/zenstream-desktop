# Contributing to ZenStream Desktop

## Choose the right repository

Use [Desktop issues](https://github.com/Loco-CTO/zenstream-desktop/issues) for the Windows app, installer, native PiP, downloads and offline library. Report shared interface and player bugs in [Web](https://github.com/Loco-CTO/zenstream/issues), Android behavior in [Mobile](https://github.com/Loco-CTO/zenstream-mobile/issues) and server preparation or API problems in [Orchestrator](https://github.com/Loco-CTO/zenstream-orchestrator/issues). If ownership is unclear, file one report and explain which clients reproduce it.

## Report a problem

Search existing issues and use the [issue chooser](https://github.com/Loco-CTO/zenstream-desktop/issues/new/choose). Include the Windows version, Desktop and Web revisions from Settings, Orchestrator version and the smallest reproduction you can provide. For playback issues, specify the media type, online or offline mode, and which window had focus.

Redact server addresses, private titles, personal paths, account details, tokens and cookies from evidence. Use a private reporting channel listed in the repository's [Security tab](https://github.com/Loco-CTO/zenstream-desktop/security) for sensitive vulnerabilities. Keep exploit details out of public issues.

## Propose a change

Discuss substantial features in an issue first. Describe the problem, alternatives, acceptance criteria and any companion changes. Follow the [source setup](README.md#run-from-source) and use a focused branch. Shared UI and keyboard behavior belong in Web. Keep privileged Windows operations behind the Electron bridge.

## Validate the change

- Run `npm test` and the relevant [development checks](README.md#development-checks). For packaging changes, build and launch the unpacked app.
- Exercise affected controls with real playback. Check focus, PiP transitions, offline restart and reconnection when relevant. Use an isolated profile for storage changes.
- For shared changes, repeat the affected flow in Web and link the companion PR. Include before and after evidence for visible changes, using media you can share.
- Update the relevant guide when behavior, setup or release steps change.

## Submit a pull request

Use the [PR template](.github/PULL_REQUEST_TEMPLATE.md) and a concise conventional title such as `fix(downloads): resume interrupted transfers`. Record checks, limitations, compatibility and rollout order. Link related issues and companion changes. Contributors are responsible for reviewing all submitted changes.

See the [triage guide](docs/triage.md) for labels and metadata maintenance.
