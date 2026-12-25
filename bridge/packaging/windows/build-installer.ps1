# Builds the Windows installer from an assembled folder: the program, NOTICES, SOURCE.txt,
# BUILD-INFO.json and README-dev-build.txt.
param(
    [Parameter(Mandatory)][string]$SourceRoot,
    [Parameter(Mandatory)][string]$OutDir,
    [Parameter(Mandatory)][string]$Name
)
$ErrorActionPreference = "Stop"
$version = [regex]::Match((Get-Content -Raw "$PSScriptRoot\..\..\pyproject.toml"), '(?m)^version = "([^"]+)"').Groups[1].Value
if (-not $version) { throw "No version in pyproject.toml" }
$iscc = "${env:ProgramFiles(x86)}\Inno Setup 6\ISCC.exe"
if (-not (Test-Path $iscc)) { throw "Inno Setup 6 is not installed" }
& $iscc /Qp "/DAppVersion=$version" "/DSourceRoot=$SourceRoot" "/O$OutDir" "/F$Name" "$PSScriptRoot\installer.iss"
if ($LASTEXITCODE -ne 0) { throw "ISCC failed with exit code $LASTEXITCODE" }
