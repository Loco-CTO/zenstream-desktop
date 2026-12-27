# Windows releases

## Select the Web revision

The [Desktop workflow](../.github/workflows/desktop.yml) runs against Web main on pushes and pull requests. During initial integration, the Desktop repository variable `BOOTSTRAP_WEB_SHA` supplies a compatible commit only while main lacks the Desktop bridge. Automated release builds resolve published tags.

The [release resolver](../scripts/resolve-release.cjs) checks the newest stable Web release and any newer preview hourly. Web can also send a `web-published` event when its optional `DESKTOP_DISPATCH_TOKEN` secret has contents write access scoped to Desktop. Tags without Desktop support and existing Desktop drafts or releases are skipped.

## Prepare and review

1. For a rehearsal, run **Desktop** with `verify_only` enabled or dispatch `web-verify`. This builds the installer and checks its assets without creating a release.
2. For a host-only patch, choose a published `web_tag` and supply a distinct `desktop_version` without the leading v. Keep the same major, minor and release channel. The default Web tag for manual runs is the latest stable release.
3. Compare both commits in `renderer-build.json` with the intended Web and Desktop revisions. Verify the installer, blockmap and update metadata belong to the same build. The verification job checks the installer SHA-512 digest.
4. Review the draft and release notes. Link companion changes and describe upgrade requirements. Mark RC builds as prereleases. Publish only after checking the intended channel.

For coordinated Preview staging, the repository owner can dispatch **Desktop** on `main` before the Web RC is public. First verify the Web draft's `release-verification.txt` and its sealed `release-manifest.json`. Supply the RC `web_tag`, sealed `web_draft_sha`, and `web_draft_digest` together. The workflow checks the live Web candidate ref, package version, and both registry references. It uses the regular signing environment and creates an unpublished Desktop draft. Leave `desktop_version` and `verify_only` unset for this path. Publish the matching Web RC and confirm its Preview ref before publishing Desktop.

## Signing and updates

Interactive Setup opens the ZenStream installation window from the package. It uses the same theme and controls as the updater. Users can review the version, choose an empty destination and install scope, or reinstall at the existing registered destination. The underlying NSIS installer still handles Windows registration, access elevation, and shortcuts. Managed installations can continue to call Setup with `/S`.

Set the Desktop variable `ZENSTREAM_WINDOWS_PUBLISHER` to the signing certificate subject common name. Store `WIN_CSC_LINK` and `WIN_CSC_KEY_PASSWORD` as Actions secrets. Configuring the publisher requires signing. Verify the Setup executable and installed ZenStream.exe with PowerShell's `Get-AuthenticodeSignature` and confirm `publisherName` in `resources/app-update.yml`.

Desktop builds with a project trust root verify the update manifest and installer using [the Desktop updater](../src/project-updates.cjs). Stable checks the latest published stable release. Preview also checks published candidates tied to the current Web Preview revision. Versions allows a manual check, download, cancellation, and installation. The legacy Authenticode path remains available to earlier signed configurations. Users upgrading from a build without the project trust root must first install a build that contains it.

The per-user in-place updater additionally checks Authenticode against the installed publisher and requires the signed `staged-nsis-v1` installer layout. Setup extracts to a private staging folder before Desktop exits. The independent updater exchanges application directories on the installation volume, keeps the previous binaries for recovery, and changes the Windows registered version after the restarted Desktop confirms its bundled renderer started. The app profile and every configured download root must be outside the application directory. The updater currently requires an eligible per-user Windows registration. Per-machine access and upgrades across a signing publisher change require separate qualification.

The Desktop workflow uses the `desktop-update-signing` environment. Its deployment allowlist permits the `main` branch. The signing job also checks the release event and runs only after the resolved installer build. Signing runs automatically for the existing draft-release process, with no environment reviewer gate. Only the signing step reads `DESKTOP_UPDATE_SIGNING_PRIVATE_KEY`. The separate draft job attaches the installer, blockmap and signed manifest in the same release. Keep the manifest and its binary signature with the exact installer and tag they describe.

The production Ed25519 public key has SPKI SHA-256 fingerprint `3466e5b84a270affaca6ae519d0f7746efe20cbd21cd651a0119d9b63e4ea8f8`.

### Backup and key rotation

Keep a passphrase-encrypted age recovery backup on offline storage. Store the passphrase separately. To restore, use the official age client on a trusted workstation and pipe the decrypted output directly into the authorized secret upload or a local signing process. Verify the SHA-256 fingerprint of the derived Ed25519 SPKI public key before using the recovered key. Keep private material out of files, shell arguments, logs, and workflow artifacts.

For planned rotation, ship the new public key alongside the old key in a release signed by the old key. Once installed clients trust the new key, change the signing secret and sign with the new key. Retire the old trust root from subsequent builds. If a key may have been compromised, suspend signing, remove its environment secret, identify impacted releases, and distribute a recovery build through a separately trusted channel. Existing clients that still trust the compromised key require an independent trust transition. A downloaded manifest cannot establish or replace a trust root. Manifest expiry bounds how long an unchanged signed manifest can be accepted.
