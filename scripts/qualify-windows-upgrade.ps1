param(
    [Parameter(Mandatory)] [string] $WebDirectory,
    [Parameter(Mandatory)] [string] $EvidenceDirectory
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

    $manifestKey = Join-Path $lab.FullName 'manifest-key.pem'
    node scripts/qualify-windows-upgrade.cjs key $manifestKey $trust
    $publisher = 'ZenStream Disposable Windows Qualification'
    $certificate = New-SelfSignedCertificate -Type CodeSigningCert -Subject "CN=$publisher" `
        -CertStoreLocation 'Cert:\CurrentUser\My' -NotAfter (Get-Date).AddDays(2)
    $certificateFile = Join-Path $lab.FullName 'qualification.cer'
    Export-Certificate -Cert $certificate -FilePath $certificateFile | Out-Null
    Import-Certificate -FilePath $certificateFile -CertStoreLocation 'Cert:\CurrentUser\Root' | Out-Null
    Import-Certificate -FilePath $certificateFile -CertStoreLocation 'Cert:\CurrentUser\TrustedPublisher' | Out-Null
    $env:WIN_CSC_KEY_PASSWORD = [guid]::NewGuid().ToString('N')
    $env:WIN_CSC_LINK = Join-Path $lab.FullName 'qualification.pfx'
    Export-PfxCertificate -Cert $certificate -FilePath $env:WIN_CSC_LINK `
        -Password (ConvertTo-SecureString $env:WIN_CSC_KEY_PASSWORD -AsPlainText -Force) | Out-Null
    $env:ZENSTREAM_WINDOWS_PUBLISHER = $publisher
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
    $webVersion = (Get-Content (Join-Path $web 'package.json') -Raw | ConvertFrom-Json).version
    $packages = @{}
    foreach ($version in '1.13.0-rc.3', '1.13.0-rc.4') {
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
        foreach ($store in 'My', 'Root', 'TrustedPublisher') {
            Remove-Item -LiteralPath "Cert:\CurrentUser\$store\$($certificate.Thumbprint)" -ErrorAction SilentlyContinue
        }
    }
    if ($env:WIN_CSC_LINK) { Remove-Item -LiteralPath $env:WIN_CSC_LINK -ErrorAction SilentlyContinue }
    if ($manifestKey) { Remove-Item -LiteralPath $manifestKey -ErrorAction SilentlyContinue }
    Remove-Item Env:WIN_CSC_KEY_PASSWORD -ErrorAction SilentlyContinue
}
