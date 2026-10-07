[CmdletBinding()]
param(
    [switch]$SkipBuild
)

$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$stageRoot = Join-Path $root '.release-stage'
$packageRoot = Join-Path $stageRoot 'package'
$archive = Join-Path $root 'release.tgz'

function Assert-Path([string]$Path, [string]$Description) {
    if (-not (Test-Path -LiteralPath $Path)) {
        throw "$Description was not found: $Path"
    }
}

function Copy-PackageFile([string]$RelativePath) {
    $source = Join-Path $root $RelativePath
    Assert-Path $source "Required package file"
    $destination = Join-Path $packageRoot $RelativePath
    $parent = Split-Path -Parent $destination
    if (-not (Test-Path -LiteralPath $parent)) {
        New-Item -ItemType Directory -Path $parent -Force | Out-Null
    }
    Copy-Item -LiteralPath $source -Destination $destination -Force
}

Set-Location -LiteralPath $root

Assert-Path (Join-Path $root 'package.json') 'Package manifest'
Assert-Path (Join-Path $root 'node_modules') 'Installed dependencies'

if (-not $SkipBuild) {
    Write-Host 'Building library...' -ForegroundColor Cyan
    & npm run build:lib
    if ($LASTEXITCODE -ne 0) {
        throw "npm run build:lib failed with exit code $LASTEXITCODE"
    }
}

Assert-Path (Join-Path $root 'lib') 'Library output'

if (Test-Path -LiteralPath $stageRoot) {
    Remove-Item -LiteralPath $stageRoot -Recurse -Force
}
New-Item -ItemType Directory -Path $packageRoot -Force | Out-Null

# Match package.json's `files` allowlist and npm's package root layout.
Copy-PackageFile 'package.json'
Copy-PackageFile 'README.md'
Copy-PackageFile 'CHANGELOG.md'
Copy-PackageFile 'LICENSE'

# package.json publishes this generated vendored-license file. Keep the source
# tree's existing license as the single source of truth when the generated
# root copy has not been created yet.
$esbuildLicense = Join-Path $root 'ESBUILD-LICENSE.md'
if (-not (Test-Path -LiteralPath $esbuildLicense)) {
    $esbuildLicense = Join-Path $root 'src\host\esbuild-wasm\LICENSE.md'
}
Assert-Path $esbuildLicense 'esbuild license'
Copy-Item -LiteralPath $esbuildLicense -Destination (Join-Path $packageRoot 'ESBUILD-LICENSE.md') -Force

$libDestination = Join-Path $packageRoot 'lib'
Copy-Item -LiteralPath (Join-Path $root 'lib') -Destination $libDestination -Recurse -Force

if (Test-Path -LiteralPath $archive) {
    Remove-Item -LiteralPath $archive -Force
}

Write-Host 'Creating release.tgz with gzip compression...' -ForegroundColor Cyan

# Windows PowerShell 5.1 has no built-in tar command. Prefer the native tar
# shipped with modern Windows. The `-z` flag is required: it writes a gzip-
# compressed tar archive matching npm's `.tgz` format. npm archives contain a
# `package/` directory,
# which is retained here so the archive can be extracted directly as an npm
# package artifact.
$tar = Get-Command tar -CommandType Application -ErrorAction SilentlyContinue
if (-not $tar) {
    throw 'A native tar executable is required. Install Windows 10/11 tar support or run this script in PowerShell with tar available.'
}

& $tar.Source -czf $archive -C $stageRoot package
if ($LASTEXITCODE -ne 0) {
    throw "tar failed with exit code $LASTEXITCODE"
}

Remove-Item -LiteralPath $stageRoot -Recurse -Force

$size = (Get-Item -LiteralPath $archive).Length
Write-Host "Created $archive ($size bytes)" -ForegroundColor Green
Write-Host 'Archive root: package/' -ForegroundColor DarkGray
