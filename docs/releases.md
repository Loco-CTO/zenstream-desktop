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

The per-user in-place updater requires the `staged-nsis-v2` layout. Production releases may be unsigned by Windows. The Ed25519 manifest binds the installer SHA-512, the complete extracted file tree and the independent updater runtime. The release build extracts the actual installer to calculate these digests. The client verifies the installer before extraction, the extracted tree before starting the worker, the worker before launch, and the replacement tree before and after the directory exchange.

The updater journals the directory exchange and restores the previous application if startup fails. On a subsequent launch, Desktop resumes an interrupted transaction when the application directory is available. If Windows stops between the directory renames and the normal shortcut cannot open the app, launch `ZenStream.exe` from the adjacent `<installation-folder>.update-<id>.previous` directory to resume recovery. The previous files and user data remain on disk. If recovery cannot start, run the official installer in place.

When a release is configured for Authenticode, the signed manifest also requires publisher verification. A signed installation cannot automatically downgrade to an unsigned installer. Configure the publisher and certificate together as described above and qualify that configuration separately. A failed publisher check never falls back to the unsigned path.

The independent updater retains the previous application directory, restarts Desktop, and updates the Windows registration after the new renderer acknowledges startup. An interrupted exchange or failed startup restores the previous directory. The app profile and every configured download root must be outside the application directory. Automatic updates currently require a per-user Windows registration. Per-machine access and changes between signing publishers require separate qualification. Integrity checks protect against modified downloads and staging files. A process that already controls the user's account can alter that account's files and registry, so this mechanism cannot protect against a fully compromised account.

The updater verifies the staged candidate while Desktop is still open, then verifies the installed tree again before starting it. The updater closes automatically once the new renderer has acknowledged startup and the registration is committed. Interactive Setup closes its window before the NSIS bootstrapper launches the registered application when the launch option is selected.

### Migrate RC4 and RC5

The updater shipped in RC4 and RC5 requires a valid Authenticode publisher before it can start the new updater. Their production installers and executables are unsigned. Those installed clients cannot securely reach the fixed updater automatically. The first upgrade must use the official installer in place. Later updates can use the new automatic path.

1. Download the matching x64 installer, `ZenStream-Update-<version>-x64.json` and its `.sig` from the same official Desktop release.
2. Verify the files using a trusted Desktop source checkout with the production public key. With Node 24 or newer, run the following command from that checkout, replacing the paths and version with the downloaded values.

   `node scripts/verify-desktop-release.cjs <manifest.json> <manifest.json.sig> <installer.exe> <version>`

   The verifier checks the Ed25519 signature, release identity, expiry, installer size and SHA-512. The production public-key fingerprint is listed below. Do not run the installer if verification fails.
3. Close ZenStream, then open the verified installer. Keep the existing installation location and scope. Finish Setup and start ZenStream. Do not uninstall or delete the profile or download folders. Check the version in Settings and confirm the existing account, settings and offline downloads remain available.

### Qualification and release gate

The Windows qualification workflow builds with the unsigned production configuration and a disposable Ed25519 test key. It exercises the custom Setup and the automatic upgrade using RC5- and RC6-versioned builds of the fixed code, and captures the update phases and restart. The release workflow additionally verifies and installs the actual published RC5 and the exact signed-manifest RC6 artifacts on a disposable Windows runner, checks the existing registration and profile data, and starts the target version. This last test uses the manual in-place path because the installed RC5 updater cannot accept unsigned releases. RC6 drafting is gated on both qualification runs. Review the uploaded evidence before publishing.

The qualification runner uses synthetic profile data. Real authenticated accounts, custom download locations and offline playback should also be checked on a representative Windows installation before publication. The test-only bootstrap supplies the local feed and captures transient UI phases. It is absent from production packages.

The Desktop workflow uses the `desktop-update-signing` environment. Its deployment allowlist permits the `main` branch. The signing job also checks the release event and runs only after the resolved installer build. Signing runs automatically for the existing draft-release process, with no environment reviewer gate. Only the signing step reads `DESKTOP_UPDATE_SIGNING_PRIVATE_KEY`. The separate draft job attaches the installer, blockmap and signed manifest in the same release. Keep the manifest and its binary signature with the exact installer and tag they describe.

The production Ed25519 public key has SPKI SHA-256 fingerprint `3466e5b84a270affaca6ae519d0f7746efe20cbd21cd651a0119d9b63e4ea8f8`.

### Backup and key rotation

Keep a passphrase-encrypted age recovery backup on offline storage. Store the passphrase separately. To restore, use the official age client on a trusted workstation and pipe the decrypted output directly into the authorized secret upload or a local signing process. Verify the SHA-256 fingerprint of the derived Ed25519 SPKI public key before using the recovered key. Keep private material out of files, shell arguments, logs, and workflow artifacts.

For planned rotation, ship the new public key alongside the old key in a release signed by the old key. Once installed clients trust the new key, change the signing secret and sign with the new key. Retire the old trust root from subsequent builds. If a key may have been compromised, suspend signing, remove its environment secret, identify impacted releases, and distribute a recovery build through a separately trusted channel. Existing clients that still trust the compromised key require an independent trust transition. A downloaded manifest cannot establish or replace a trust root. Manifest expiry bounds how long an unchanged signed manifest can be accepted.
