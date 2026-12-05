# Zero-admin one-line installer for Reins (Windows x64).
# Usage: irm https://github.com/dqrcsc/deepseek-harness/releases/latest/download/install.ps1 | iex

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$ReinsRepo = if ($env:REINS_REPO) { $env:REINS_REPO.Trim() } else { 'dqrcsc/deepseek-harness' }
$ReinsHome = if ($env:REINS_HOME) {
  $env:REINS_HOME.Trim()
} elseif ($env:LOCALAPPDATA) {
  Join-Path $env:LOCALAPPDATA 'Reins'
} else {
  Join-Path $HOME 'AppData\Local\Reins'
}
$Mirror = if ($env:REINS_GITHUB_MIRROR) { $env:REINS_GITHUB_MIRROR.Trim().TrimEnd('/') } else { '' }
$DefaultFallbackMirror = ''
$FallbackMirror = if ($env:REINS_FALLBACK_MIRROR) { $env:REINS_FALLBACK_MIRROR.Trim().TrimEnd('/') } else { $DefaultFallbackMirror }
$RequestedVersion = if ($env:REINS_VERSION) { $env:REINS_VERSION.Trim() } else { '' }
$Target = 'win32-x64'

function Write-ReinsStep([string]$Message) {
  Write-Host "==> $Message" -ForegroundColor Cyan
}

function Write-ReinsWarn([string]$Message) {
  Write-Host "warn: $Message" -ForegroundColor Yellow
}

function Test-FallbackDisabled([string]$Value) {
  if (-not $Value) { return $true }
  $Lower = $Value.Trim().ToLowerInvariant()
  return ($Lower -eq 'off' -or $Lower -eq 'none')
}

function Get-AssetUrl([string]$AssetPath) {
  $Clean = $AssetPath.TrimStart('/')
  $Canonical = "https://github.com/$ReinsRepo/$Clean"
  if (-not $Mirror) { return $Canonical }
  if ($Mirror.Contains('{url}')) { return $Mirror.Replace('{url}', $Canonical) }
  if ($Mirror.Contains('{path}')) { return $Mirror.Replace('{path}', $Clean) }
  if ($Mirror.EndsWith("/$ReinsRepo")) { return "$Mirror/$Clean" }
  return "$Mirror/$Canonical"
}

function Get-FallbackAssetUrl([string]$AssetPath) {
  $Clean = $AssetPath.TrimStart('/')
  $Canonical = "https://github.com/$ReinsRepo/$Clean"
  if ($FallbackMirror.Contains('{url}')) { return $FallbackMirror.Replace('{url}', $Canonical) }
  if ($FallbackMirror.Contains('{path}')) { return $FallbackMirror.Replace('{path}', $Clean) }
  return "$FallbackMirror/$Clean"
}

function Test-HasFallbackMirror() {
  if (Test-FallbackDisabled $FallbackMirror) { return $false }
  $PrimaryProbe = Get-AssetUrl 'releases/latest/download/latest.json'
  $FallbackProbe = Get-FallbackAssetUrl 'releases/latest/download/latest.json'
  return ($PrimaryProbe -ne $FallbackProbe)
}

function ConvertTo-NormalizedVersion([string]$Raw) {
  $Stripped = $Raw -replace '^(?i)reins-', ''
  $Stripped = $Stripped -replace '^(?i)v', ''
  return "v$Stripped"
}

$ManifestPath = if ($RequestedVersion) {
  $Norm = ConvertTo-NormalizedVersion $RequestedVersion
  "releases/download/reins-$Norm/latest.json"
} else {
  'releases/latest/download/latest.json'
}

$TempRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("reins-install-" + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $TempRoot -Force | Out-Null

try {
  $HasFallback = Test-HasFallbackMirror
  $ActiveSource = 'first'
  $PreferStaticFirst = $HasFallback -and (-not $Mirror)
  Write-ReinsStep "正在获取发布清单 ($ReinsRepo, target=$Target)..."
  $ManifestFile = Join-Path $TempRoot 'latest.json'

  if ($HasFallback) {
    $FirstManifestUrl = if ($PreferStaticFirst) { Get-FallbackAssetUrl $ManifestPath } else { Get-AssetUrl $ManifestPath }
    $SecondManifestUrl = if ($PreferStaticFirst) { Get-AssetUrl $ManifestPath } else { Get-FallbackAssetUrl $ManifestPath }
    $SecondManifestLabel = if ($PreferStaticFirst) { '备选源 (GitHub)' } else { "备选源 ($FallbackMirror)" }
    try {
      Invoke-WebRequest -Uri $FirstManifestUrl -OutFile $ManifestFile -UseBasicParsing -TimeoutSec 15
    } catch {
      Write-ReinsWarn "主源获取发布清单失败，正在自动切换至 $SecondManifestLabel..."
      $ActiveSource = 'second'
      Invoke-WebRequest -Uri $SecondManifestUrl -OutFile $ManifestFile -UseBasicParsing -TimeoutSec 30
    }
  } else {
    $ManifestPrimaryUrl = Get-AssetUrl $ManifestPath
    Invoke-WebRequest -Uri $ManifestPrimaryUrl -OutFile $ManifestFile -UseBasicParsing -TimeoutSec 30
  }

  $Manifest = Get-Content -LiteralPath $ManifestFile -Raw -Encoding UTF8 | ConvertFrom-Json
  $EditionVersion = [string]$Manifest.editionVersion
  $ReleaseTag = [string]$Manifest.tag
  $Asset = $Manifest.assets.$Target
  if (-not $EditionVersion -or -not $ReleaseTag -or -not $Asset) {
    throw "latest.json 中未包含 $Target 架构的发行包。"
  }

  $AssetFile = [string]$Asset.file
  $ExpectedSha256 = ([string]$Asset.sha256).ToLowerInvariant()
  $ArchiveRelPath = "releases/download/$ReleaseTag/$AssetFile"
  $ArchivePath = Join-Path $TempRoot $AssetFile

  $CandidateUrls = if ($HasFallback) {
    $FirstEntry = if ($PreferStaticFirst) {
      @{ Label = "主源 ($FallbackMirror)"; Url = (Get-FallbackAssetUrl $ArchiveRelPath) }
    } else {
      @{ Label = '主源'; Url = (Get-AssetUrl $ArchiveRelPath) }
    }
    $SecondEntry = if ($PreferStaticFirst) {
      @{ Label = '备选源 (GitHub)'; Url = (Get-AssetUrl $ArchiveRelPath) }
    } else {
      @{ Label = "备选源 ($FallbackMirror)"; Url = (Get-FallbackAssetUrl $ArchiveRelPath) }
    }
    if ($ActiveSource -eq 'second') {
      @($SecondEntry, $FirstEntry)
    } else {
      @($FirstEntry, $SecondEntry)
    }
  } else {
    @(@{ Label = '主源'; Url = (Get-AssetUrl $ArchiveRelPath) })
  }

  Write-ReinsStep "正在下载 执辔 Reins $EditionVersion ($AssetFile) 并校验 SHA-256..."
  $DownloadSucceeded = $false
  $LastDownloadError = $null
  for ($i = 0; $i -lt $CandidateUrls.Count; $i++) {
    $Candidate = $CandidateUrls[$i]
    if (Test-Path -LiteralPath $ArchivePath) {
      Remove-Item -LiteralPath $ArchivePath -Force -ErrorAction SilentlyContinue
    }
    try {
      Invoke-WebRequest -Uri $Candidate.Url -OutFile $ArchivePath -UseBasicParsing
      $ActualSha256 = (Get-FileHash -LiteralPath $ArchivePath -Algorithm SHA256).Hash.ToLowerInvariant()
      if ($ActualSha256 -ne $ExpectedSha256) {
        throw "SHA-256 校验失败: 期望 $ExpectedSha256，实际 $ActualSha256"
      }
      $DownloadSucceeded = $true
      break
    } catch {
      $LastDownloadError = $_
      if (Test-Path -LiteralPath $ArchivePath) {
        Remove-Item -LiteralPath $ArchivePath -Force -ErrorAction SilentlyContinue
      }
      if ($i -lt ($CandidateUrls.Count - 1)) {
        $NextLabel = $CandidateUrls[$i + 1].Label
        Write-ReinsWarn "$($Candidate.Label) 下载或校验失败，正在自动切换至 $NextLabel..."
      }
    }
  }
  if (-not $DownloadSucceeded) {
    throw "所有更新源均无法下载并通过 SHA-256 校验 ($AssetFile): $LastDownloadError"
  }

  $ExtractDir = Join-Path $TempRoot 'extracted'
  New-Item -ItemType Directory -Path $ExtractDir -Force | Out-Null
  $SystemTar = Join-Path $env:SystemRoot 'System32\tar.exe'
  $ExtractedByTar = $false
  if (Test-Path -LiteralPath $SystemTar) {
    & $SystemTar -xf $ArchivePath -C $ExtractDir
    if ($LASTEXITCODE -eq 0) { $ExtractedByTar = $true }
  }
  if (-not $ExtractedByTar) {
    Expand-Archive -LiteralPath $ArchivePath -DestinationPath $ExtractDir -Force
  }

  $PayloadDir = $ExtractDir
  if (-not (Test-Path -LiteralPath (Join-Path $PayloadDir 'release.json'))) {
    $SubDirs = @(Get-ChildItem -LiteralPath $ExtractDir -Directory)
    if ($SubDirs.Count -eq 1 -and (Test-Path -LiteralPath (Join-Path $SubDirs[0].FullName 'release.json'))) {
      $PayloadDir = $SubDirs[0].FullName
    }
  }

  $ReleasesDir = Join-Path $ReinsHome 'releases'
  New-Item -ItemType Directory -Path $ReleasesDir -Force | Out-Null

  $CurrentFile = Join-Path $ReinsHome 'current'
  if (Test-Path -LiteralPath $CurrentFile) {
    $PrevVer = (Get-Content -LiteralPath $CurrentFile -Raw -Encoding UTF8).Trim()
    $PrevNode = Join-Path $ReleasesDir "$PrevVer\node\bin\node.exe"
    $PrevCli = Join-Path $ReleasesDir "$PrevVer\supervisor\cli.mjs"
    if ($PrevVer -eq $EditionVersion -and (Test-Path -LiteralPath $PrevNode) -and (Test-Path -LiteralPath $PrevCli)) {
      & $PrevNode $PrevCli --root $ReinsHome stop *> $null
    }
  }

  $SlotDir = Join-Path $ReleasesDir $EditionVersion
  if (Test-Path -LiteralPath $SlotDir) {
    Remove-Item -LiteralPath $SlotDir -Recurse -Force
  }
  Move-Item -LiteralPath $PayloadDir -Destination $SlotDir

  [System.IO.File]::WriteAllText($CurrentFile, "$EditionVersion`n", [System.Text.UTF8Encoding]::new($false))

  Write-ReinsStep "正在初始化命令入口、桌面快捷方式与后台常驻服务..."
  $NodeExe = Join-Path $SlotDir 'node\bin\node.exe'
  $CliMjs = Join-Path $SlotDir 'supervisor\cli.mjs'
  & $NodeExe $CliMjs --invoked-as reins --root $ReinsHome internal-postinstall
  if ($LASTEXITCODE -ne 0) {
    throw "初始化失败 (exit code $LASTEXITCODE)"
  }
} finally {
  if (Test-Path -LiteralPath $TempRoot) {
    Remove-Item -LiteralPath $TempRoot -Recurse -Force -ErrorAction SilentlyContinue
  }
}
