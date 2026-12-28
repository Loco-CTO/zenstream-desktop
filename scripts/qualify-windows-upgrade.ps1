param(
    [Parameter(Mandatory)] [string] $WebDirectory,
    [Parameter(Mandatory)] [string] $EvidenceDirectory,
    [ValidateSet('upgrade','setup')] [string] $Mode = 'upgrade'
)

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') {
    throw 'Installed-package qualification requires a disposable GitHub-hosted Windows runner.'
}
$desktop = (Resolve-Path "$PSScriptRoot/..").Path
$web = (Resolve-Path $WebDirectory).Path
$evidence = New-Item -ItemType Directory -Force -Path $EvidenceDirectory
$lab = New-Item -ItemType Directory -Path (Join-Path $env:RUNNER_TEMP ('zsu-' + [guid]::NewGuid().ToString('N')))
$registration = 'HKCU:\Software\6a5abe27-f987-57b2-955e-e222daa1475a'
$uninstall = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\6a5abe27-f987-57b2-955e-e222daa1475a'
$machine = 'HKLM:\Software\6a5abe27-f987-57b2-955e-e222daa1475a'
if ((Test-Path $registration) -or (Test-Path $machine)) { throw 'Runner already has ZenStream installed.' }
$trust = Join-Path $desktop 'src/update-trust.cjs'
$previousTrust = [IO.File]::ReadAllBytes($trust)
try {
    $env:NEXT_TELEMETRY_DISABLED = '1'
    $env:ZENSTREAM_DESKTOP = '1'
    Remove-Item Env:ZENSTREAM_WINDOWS_PUBLISHER, Env:WIN_CSC_LINK, Env:WIN_CSC_KEY_PASSWORD, Env:CSC_LINK, Env:CSC_KEY_PASSWORD -ErrorAction SilentlyContinue
    Push-Location $web
    try {
        node scripts/generate-service-worker.mjs
        node node_modules/next/dist/bin/next build
    } finally { Pop-Location }
    $manifestKey = Join-Path $lab.FullName 'manifest-key.pem'
    node scripts/qualify-windows-upgrade.cjs key $manifestKey $trust
    $env:ZENSTREAM_WEB_DIR = $web
    $config = Join-Path $lab.FullName 'qualification-builder.cjs'
    @'
const path = require("node:path");
const base = require(path.join(process.cwd(), "electron-builder.cjs"));
module.exports = {
  ...base,
  directories: {...base.directories, output: process.env.ZENSTREAM_QUALIFICATION_DIST},
  extraMetadata: {...base.extraMetadata, main: "qualify-windows-upgrade-bootstrap.cjs"},
  files: [...base.files, {from: "scripts", to: ".", filter: ["qualify-windows-upgrade-bootstrap.cjs"]}],
};
'@ | Set-Content -LiteralPath $config
    $webSha = (git -C $web rev-parse HEAD).Trim()
    $desktopSha = (git -C $desktop rev-parse HEAD).Trim()
    $webVersion = if ($env:WEB_TAG) { $env:WEB_TAG.TrimStart('v') } else {
        (Get-Content (Join-Path $web 'package.json') -Raw | ConvertFrom-Json).version
    }
    $versions = if ($Mode -eq 'setup') { @('1.13.0-rc.6') } else { @('1.13.0-rc.5', '1.13.0-rc.6') }
    $packages = @{}
    foreach ($version in $versions) {
        $env:ZENSTREAM_BUILD_INFO = @{
            webSha = $webSha; desktopSha = $desktopSha; webVersion = $webVersion
            desktopVersion = $version; channel = 'preview'
        } | ConvertTo-Json -Compress
        $env:ZENSTREAM_QUALIFICATION_DIST = Join-Path $lab.FullName $version
        node node_modules/electron-builder/out/cli/cli.js --config $config --win --x64 --publish never
        $packages[$version] = Join-Path $env:ZENSTREAM_QUALIFICATION_DIST "ZenStream-Setup-$version-x64.exe"
        if ((Get-AuthenticodeSignature -LiteralPath $packages[$version]).Status -ne 'NotSigned') {
            throw 'Qualification must use the unsigned production configuration.'
        }
        Copy-Item -LiteralPath (Join-Path $env:ZENSTREAM_QUALIFICATION_DIST 'win-unpacked/resources/renderer-build.json') -Destination (Join-Path $env:ZENSTREAM_QUALIFICATION_DIST 'renderer-build.json')
        node scripts/build-update-integrity.cjs $env:ZENSTREAM_QUALIFICATION_DIST $version x64
    }
    if ($Mode -eq 'setup') {
        $destination = Join-Path $lab.FullName 'installed'
        node scripts/qualify-windows-upgrade.cjs install $packages['1.13.0-rc.6'] $destination $evidence.FullName
        if ((Get-ItemProperty -LiteralPath $registration).InstallLocation -ne $destination -or
            (Get-ItemProperty -LiteralPath $uninstall).DisplayVersion -ne '1.13.0-rc.6') {
            throw 'Custom Setup registration differs.'
        }
        @{ unsigned = $true; registeredVersion = '1.13.0-rc.6'; desktopCommit = $desktopSha; webCommit = $webSha } |
            ConvertTo-Json | Set-Content -LiteralPath (Join-Path $evidence.FullName 'setup-verification.json')
        return
    }
    Copy-Item -LiteralPath (Join-Path $env:ZENSTREAM_QUALIFICATION_DIST 'win-unpacked/resources/renderer-build.json') -Destination (Join-Path $env:ZENSTREAM_QUALIFICATION_DIST 'renderer-build.json') -Force
    $env:DESKTOP_UPDATE_SIGNING_PRIVATE_KEY = Get-Content -LiteralPath $manifestKey -Raw
    $env:GITHUB_SHA = $desktopSha
    $env:WEB_SHA = $webSha
    $env:TARGET_TAG = 'v1.13.0-rc.6'
    try { node scripts/sign-desktop-update.cjs $env:ZENSTREAM_QUALIFICATION_DIST x64 }
    finally { Remove-Item Env:DESKTOP_UPDATE_SIGNING_PRIVATE_KEY -ErrorAction SilentlyContinue }
    $setup = Start-Process -FilePath $packages['1.13.0-rc.5'] -ArgumentList '/S', '/currentuser' -PassThru
    if (!$setup.WaitForExit(180000) -or $setup.ExitCode -ne 0) { throw 'Baseline setup failed.' }
    $installation = (Get-ItemProperty -LiteralPath $registration).InstallLocation
    $app = Join-Path $installation 'ZenStream.exe'
    if ((Get-AuthenticodeSignature -LiteralPath $app).Status -ne 'NotSigned' -or
        (Get-ItemProperty -LiteralPath $uninstall).DisplayVersion -ne '1.13.0-rc.5') {
        throw 'Baseline is not an unsigned registered RC5.'
    }
    node scripts/qualify-windows-upgrade.cjs run $app (Join-Path $env:APPDATA 'zs-qualification') $env:ZENSTREAM_QUALIFICATION_DIST $evidence.FullName
    if ((Get-ItemProperty -LiteralPath $registration).InstallLocation -ne $installation -or
        (Get-ItemProperty -LiteralPath $uninstall).DisplayVersion -ne '1.13.0-rc.6' -or
        (Get-AuthenticodeSignature -LiteralPath $app).Status -ne 'NotSigned') {
        throw 'Unsigned target registration differs.'
    }
    @{ unsigned = $true; baseline = '1.13.0-rc.5'; target = '1.13.0-rc.6'; desktopCommit = $desktopSha; webCommit = $webSha
       baselineSetupSha256 = (Get-FileHash $packages['1.13.0-rc.5']).Hash
       targetSetupSha256 = (Get-FileHash $packages['1.13.0-rc.6']).Hash
       qualifier = 'Both versions rebuilt from candidate code with a disposable Ed25519 key.' } |
        ConvertTo-Json | Set-Content -LiteralPath (Join-Path $evidence.FullName 'unsigned-package-verification.json')
} finally {
    [IO.File]::WriteAllBytes($trust, $previousTrust)
    if ($manifestKey) { Remove-Item -LiteralPath $manifestKey -ErrorAction SilentlyContinue }
}
