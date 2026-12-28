param(
    [Parameter(Mandatory)] [string] $ReleaseDirectory,
    [Parameter(Mandatory)] [string] $Version,
    [Parameter(Mandatory)] [string] $EvidenceDirectory
)

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') {
    throw 'Migration qualification requires a disposable GitHub-hosted Windows runner.'
}
if ($Version -notmatch '^\d+\.\d+\.\d+(?:-rc\.[1-9]\d*)?$') { throw 'Invalid release version.' }
$release = (Resolve-Path -LiteralPath $ReleaseDirectory).Path
$lab = New-Item -ItemType Directory -Path (Join-Path $env:RUNNER_TEMP ('zsm-' + [guid]::NewGuid().ToString('N')))
$evidence = New-Item -ItemType Directory -Force -Path $EvidenceDirectory
$registration = 'HKCU:\Software\6a5abe27-f987-57b2-955e-e222daa1475a'
$uninstall = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\6a5abe27-f987-57b2-955e-e222daa1475a'
$machine = 'HKLM:\Software\6a5abe27-f987-57b2-955e-e222daa1475a'
if ((Test-Path $registration) -or (Test-Path $machine)) { throw 'Runner already has ZenStream installed.' }
$baseline = '1.13.0-rc.5'
$baseName = "ZenStream-Setup-$baseline-x64.exe"
$baseManifest = "ZenStream-Update-$baseline-x64.json"
gh release download "v$baseline" --repo Loco-CTO/zenstream-desktop --dir $lab.FullName --pattern $baseName --pattern $baseManifest --pattern "$baseManifest.sig"
$targetName = "ZenStream-Setup-$Version-x64.exe"
$targetManifest = "ZenStream-Update-$Version-x64.json"
node "$PSScriptRoot/verify-desktop-release.cjs" (Join-Path $lab.FullName $baseManifest) (Join-Path $lab.FullName "$baseManifest.sig") (Join-Path $lab.FullName $baseName) $baseline
node "$PSScriptRoot/verify-desktop-release.cjs" (Join-Path $release $targetManifest) (Join-Path $release "$targetManifest.sig") (Join-Path $release $targetName) $Version
$baselineSetup = Join-Path $lab.FullName $baseName
$targetSetup = Join-Path $release $targetName
foreach ($file in @($baselineSetup, $targetSetup)) {
    if ((Get-AuthenticodeSignature -LiteralPath $file).Status -ne 'NotSigned') { throw 'Qualification expects unsigned production installers.' }
}
function Invoke-Setup([string] $File) {
    $child = Start-Process -FilePath $File -ArgumentList '/S', '/currentuser' -PassThru
    if (!$child.WaitForExit(180000) -or $child.ExitCode -ne 0) { throw 'In-place setup failed.' }
}
Invoke-Setup $baselineSetup
$location = (Get-ItemProperty -LiteralPath $registration).InstallLocation
if ((Get-ItemProperty -LiteralPath $uninstall).DisplayVersion -ne $baseline) { throw 'Baseline registration differs.' }
$profile = Join-Path $lab.FullName 'profile'
node "$PSScriptRoot/qualify-release-state.cjs" seed $profile
Invoke-Setup $targetSetup
if ((Get-ItemProperty -LiteralPath $registration).InstallLocation -ne $location -or
    (Get-ItemProperty -LiteralPath $uninstall).DisplayVersion -ne $Version) { throw 'Target registration differs.' }
$app = Join-Path $location 'ZenStream.exe'
if ((Get-AuthenticodeSignature -LiteralPath $app).Status -ne 'NotSigned') { throw 'Target application is not unsigned.' }
node "$PSScriptRoot/qualify-release-state.cjs" check $profile
node "$PSScriptRoot/qualify-release-state.cjs" launch $profile $app $Version
node "$PSScriptRoot/qualify-release-state.cjs" check $profile
@{
    baseline = $baseline; target = $Version; registrationPreserved = $true
    unsigned = $true; statePreserved = $true; targetStarted = $true
    migration = 'manual in-place setup'; installerSha256 = (Get-FileHash -LiteralPath $targetSetup).Hash
} | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $evidence.FullName 'migration.json')
