# SPDX-License-Identifier: AGPL-3.0-only
# Builds the Windows app of a checkout and packs it. It needs what native/windows/make-core.ps1 names.
param([Parameter(Mandatory)] [string] $Source, [Parameter(Mandatory)] [string] $Out)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true

$Source = Resolve-Path $Source
$app = "$Source/native/windows/SilentSuite"
$stage = "$(New-Item -ItemType Directory "$([IO.Path]::GetTempPath())/$([Guid]::NewGuid())")"
$folder = "$stage/SilentSuite Test"
$env:SILENTSUITE_COMMIT = git -C $Source rev-parse --short=9 HEAD
$env:SILENTSUITE_DATE = git -C $Source log -1 --format=%cs

& "$Source/native/windows/make-core.ps1"
Push-Location "$Source/native/windows"
try {
    dotnet restore SilentSuite --locked-mode
    dotnet publish SilentSuite -c Release --no-restore -o $folder
}
finally {
    Pop-Location
}
$version = (Get-Item "$folder/SilentSuite.exe").VersionInfo.ProductVersion
# Otherwise nobody could say which build a tester has.
if (-not $version.EndsWith("($env:SILENTSUITE_COMMIT, $env:SILENTSUITE_DATE)")) { throw "The build says $version" }
python "$PSScriptRoot/../notices.py" --source $Source --commit (git -C $Source rev-parse HEAD) `
    --crates "$Source/native/core/Cargo.toml" x86_64-pc-windows-msvc --packages "$app/obj/project.assets.json" `
    --generator 'uniffi-bindgen-cs (MPL-2.0) https://github.com/NordSecurity/uniffi-bindgen-cs' $folder
New-Item -ItemType Directory -Force $Out | Out-Null
Compress-Archive $folder "$Out/SilentSuite-Test-windows-x64.zip"
Remove-Item -Recurse $stage
