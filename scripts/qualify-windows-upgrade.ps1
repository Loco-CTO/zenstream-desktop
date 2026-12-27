param(
    [Parameter(Mandatory)] [string] $WebDirectory,
    [Parameter(Mandatory)] [string] $EvidenceDirectory,
    [ValidateSet('upgrade','setup')] [string] $Mode = 'upgrade'
)

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') {
    throw 'This installed-package test requires a disposable GitHub-hosted Windows runner.'
}

$desktop = (Resolve-Path "$PSScriptRoot/..").Path
$web = (Resolve-Path $WebDirectory).Path
$evidence = New-Item -ItemType Directory -Force -Path $EvidenceDirectory
$lab = New-Item -ItemType Directory -Path (Join-Path $env:RUNNER_TEMP ('zsu-' + [guid]::NewGuid().ToString('N').Substring(0, 8)))
$registration = 'HKCU:\Software\6a5abe27-f987-57b2-955e-e222daa1475a'
$machineRegistration = 'HKLM:\Software\6a5abe27-f987-57b2-955e-e222daa1475a'
if ((Test-Path $registration) -or (Test-Path $machineRegistration)) {
    throw 'The isolated runner already has a ZenStream Desktop installation.'
}

$trust = Join-Path $desktop 'src/update-trust.cjs'
$previousTrust = [IO.File]::ReadAllBytes($trust)
$certificate = $null
$profile = Join-Path $env:APPDATA 'zs-qualification'
try {
    $env:NEXT_TELEMETRY_DISABLED = '1'
    $env:ZENSTREAM_DESKTOP = '1'
    Push-Location $web
    try {
        node scripts/generate-service-worker.mjs
        node node_modules/next/dist/bin/next build
    } finally { Pop-Location }
    Write-Host 'Finished building the pinned Web renderer'

    $manifestKey = Join-Path $lab.FullName 'manifest-key.pem'
    node scripts/qualify-windows-upgrade.cjs key $manifestKey $trust
    Write-Host 'Created the disposable update manifest signer'
    $publisher = 'ZenStream Disposable Windows Qualification'
    $certificate = New-SelfSignedCertificate -Type CodeSigningCert -Subject "CN=$publisher" `
        -KeyProtection None -CertStoreLocation 'Cert:\CurrentUser\My' -NotAfter (Get-Date).AddDays(2)
    Write-Host 'Created the disposable Authenticode certificate'
    $certificateFile = Join-Path $lab.FullName 'qualification.cer'
    Export-Certificate -Cert $certificate -FilePath $certificateFile | Out-Null
    # A CurrentUser root import can prompt for confirmation on the runner's desktop.
    # Use the disposable runner machine stores to keep this test noninteractive.
    Import-Certificate -FilePath $certificateFile -CertStoreLocation 'Cert:\LocalMachine\Root' | Out-Null
    Import-Certificate -FilePath $certificateFile -CertStoreLocation 'Cert:\LocalMachine\TrustedPublisher' | Out-Null
    Write-Host 'Configured certificate trust on the disposable runner'
    $env:WIN_CSC_KEY_PASSWORD = [guid]::NewGuid().ToString('N')
    $env:WIN_CSC_LINK = Join-Path $lab.FullName 'qualification.pfx'
    Export-PfxCertificate -Cert $certificate -FilePath $env:WIN_CSC_LINK `
        -Password (ConvertTo-SecureString $env:WIN_CSC_KEY_PASSWORD -AsPlainText -Force) | Out-Null
    Write-Host 'Exported the test-only package signer'
    $env:ZENSTREAM_WINDOWS_PUBLISHER = $publisher
    $env:ZENSTREAM_WEB_DIR = $web
    # The short-lived runner certificate is checked during this job. Never send a
    # disposable qualification signature to the production timestamp service.
    $env:ELECTRON_BUILDER_OFFLINE = 'true'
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
    $webVersion = (Get-Content (Join-Path $web 'package.json') -Raw | ConvertFrom-Json).version
    $packages = @{}
    $versions = if ($Mode -eq 'setup') { @('1.13.0-rc.4') } else { @('1.13.0-rc.3', '1.13.0-rc.4') }
    foreach ($version in $versions) {
        Write-Host "Building and signing disposable Desktop $version"
        $env:ZENSTREAM_BUILD_INFO = @{
            webSha = $webSha; desktopSha = $desktopSha; webVersion = $webVersion
            desktopVersion = $version; channel = 'preview'
        } | ConvertTo-Json -Compress
        $env:ZENSTREAM_QUALIFICATION_DIST = Join-Path $lab.FullName $version
        node node_modules/electron-builder/out/cli/cli.js --config $config --win --x64 --publish never
        $packages[$version] = Join-Path $env:ZENSTREAM_QUALIFICATION_DIST "ZenStream-Setup-$version-x64.exe"
        $signed = Get-AuthenticodeSignature -LiteralPath $packages[$version]
        if ($signed.Status -ne 'Valid' -or $signed.SignerCertificate.Thumbprint -ne $certificate.Thumbprint) {
            throw "Setup $version does not have the valid disposable Authenticode signature."
        }
    }

    if ($Mode -eq 'setup') {
        $destination = Join-Path $lab.FullName 'installed'
        Write-Host 'Testing the registered custom installation'
        node scripts/qualify-windows-upgrade.cjs install $packages['1.13.0-rc.4'] $destination $evidence.FullName
        $actual = (Get-ItemProperty -LiteralPath $registration).InstallLocation
        if ($actual -ne $destination) { throw 'Custom Setup did not use the selected destination.' }
        $application = Get-AuthenticodeSignature -LiteralPath (Join-Path $actual 'ZenStream.exe')
        if ($application.Status -ne 'Valid' -or $application.SignerCertificate.Thumbprint -ne $certificate.Thumbprint) {
            throw 'The application installed by custom Setup does not have the designated signer.'
        }
        @{ desktopCommit = $desktopSha; webCommit = $webSha; registeredVersion = '1.13.0-rc.4'; sameCodeSigner = $certificate.Thumbprint } |
            ConvertTo-Json | Set-Content -LiteralPath (Join-Path $evidence.FullName 'signed-setup-verification.json')
        return
    }

    Copy-Item -LiteralPath (Join-Path $env:ZENSTREAM_QUALIFICATION_DIST 'win-unpacked/resources/renderer-build.json') `
        -Destination (Join-Path $env:ZENSTREAM_QUALIFICATION_DIST 'renderer-build.json')
    $env:DESKTOP_UPDATE_SIGNING_PRIVATE_KEY = Get-Content -LiteralPath $manifestKey -Raw
    $env:GITHUB_SHA = $desktopSha
    $env:WEB_SHA = $webSha
    $env:TARGET_TAG = 'v1.13.0-rc.4'
    try { node scripts/sign-desktop-update.cjs $env:ZENSTREAM_QUALIFICATION_DIST x64 }
    finally { Remove-Item Env:DESKTOP_UPDATE_SIGNING_PRIVATE_KEY -ErrorAction SilentlyContinue }

    $setup = Start-Process -FilePath $packages['1.13.0-rc.3'] -ArgumentList '/S', '/currentuser' -PassThru
    if (!$setup.WaitForExit(120000)) { throw 'The baseline installer did not finish.' }
    if ($setup.ExitCode -ne 0) { throw "The baseline installer failed with exit code $($setup.ExitCode)." }
    $installation = (Get-ItemProperty -LiteralPath $registration).InstallLocation
    $app = Join-Path $installation 'ZenStream.exe'
    $signed = Get-AuthenticodeSignature -LiteralPath $app
    if ($signed.Status -ne 'Valid' -or $signed.SignerCertificate.Thumbprint -ne $certificate.Thumbprint) {
        throw 'The registered baseline application does not have the valid disposable signature.'
    }
    Write-Host 'Testing the signed in-place upgrade and restarted application'
    node scripts/qualify-windows-upgrade.cjs run $app $profile $env:ZENSTREAM_QUALIFICATION_DIST $evidence.FullName
    $registered = Get-ItemProperty -LiteralPath 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\6a5abe27-f987-57b2-955e-e222daa1475a'
    if ($registered.DisplayVersion -ne '1.13.0-rc.4' -or (Get-ItemProperty $registration).InstallLocation -ne $installation) {
        throw 'The registered app install path or target version does not match the completed upgrade.'
    }
    $signed = Get-AuthenticodeSignature -LiteralPath $app
    if ($signed.Status -ne 'Valid' -or $signed.SignerCertificate.Thumbprint -ne $certificate.Thumbprint) {
        throw 'The upgraded application did not retain the valid disposable signature.'
    }
    [ordered]@{
        desktopCommit = $desktopSha; webCommit = $webSha; registeredVersion = $registered.DisplayVersion
        sameCodeSigner = $certificate.Thumbprint
        baselineSetupSha256 = (Get-FileHash -LiteralPath $packages['1.13.0-rc.3']).Hash
        candidateSetupSha256 = (Get-FileHash -LiteralPath $packages['1.13.0-rc.4']).Hash
        qualifier = 'Production identity, disposable signer and feed. RC3-versioned baseline rebuilt from the candidate source.'
    } | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $evidence.FullName 'signed-package-verification.json')
} finally {
    [IO.File]::WriteAllBytes($trust, $previousTrust)
    if ($certificate) {
        foreach ($store in 'CurrentUser\My', 'LocalMachine\Root', 'LocalMachine\TrustedPublisher') {
            Remove-Item -LiteralPath "Cert:\$store\$($certificate.Thumbprint)" -ErrorAction SilentlyContinue
        }
    }
    if ($env:WIN_CSC_LINK) { Remove-Item -LiteralPath $env:WIN_CSC_LINK -ErrorAction SilentlyContinue }
    if ($manifestKey) { Remove-Item -LiteralPath $manifestKey -ErrorAction SilentlyContinue }
    Remove-Item Env:ELECTRON_BUILDER_OFFLINE -ErrorAction SilentlyContinue
    Remove-Item Env:WIN_CSC_KEY_PASSWORD -ErrorAction SilentlyContinue
}
