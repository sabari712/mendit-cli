# Mendit installer for Windows (PowerShell 5.1+ / 7+)
# Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
#
#   From GitHub:   irm https://raw.githubusercontent.com/sabari712/mendit-cli/main/install.ps1 | iex
#   From a clone:  powershell -ExecutionPolicy Bypass -File .\install.ps1
#
# Options:
#   $env:MENDIT_VERSION = "v1.0.0"       install a specific release
#   $env:MENDIT_REPO = "owner/repo"      install from a fork

# The block keeps the settings and functions below out of your terminal session.
& {
  $ErrorActionPreference = "Stop"
  $ProgressPreference = "SilentlyContinue" # Windows PowerShell's progress bar makes downloads many times slower
  $Repo = if ($env:MENDIT_REPO) { $env:MENDIT_REPO } else { "sabari712/mendit-cli" }
  $MinNode = [Version]"22.12.0"

  function Write-Step($msg) { Write-Host "==> $msg" -ForegroundColor Green }
  function Fail($msg) {
    Write-Host "error: $msg" -ForegroundColor Red
    if ($PSCommandPath) { exit 1 }
    throw "Mendit was not installed." # started with iex, where "exit" would close the window and hide the message
  }
  # Pick up newly installed programs, and keep what this terminal already had (nvm, fnm, and volta set PATH per terminal).
  function Update-SessionPath {
    $env:Path = @([Environment]::GetEnvironmentVariable("Path", "Machine"), [Environment]::GetEnvironmentVariable("Path", "User"), $env:Path) -join ";"
  }
  # npm.cmd first, because Windows blocks npm.ps1 (and every other script file) by default.
  function Invoke-Npm {
    $npm = Get-Command npm.cmd, npm.exe, npm -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $npm) { Fail "npm is missing. Reinstall Node.js from https://nodejs.org and run this again." }
    & $npm.Source @args
  }
  function Install-Global($target) {
    Invoke-Npm install -g $target --no-fund --no-audit
    if ($LASTEXITCODE -ne 0) { Fail "npm install failed (see above). If it's a permissions error, run PowerShell as your normal user, not elevated." }
  }
  function Install-FromSource($dir) {
    Write-Step "Building Mendit from $dir"
    Push-Location $dir
    try {
      Invoke-Npm ci --no-fund --no-audit
      if ($LASTEXITCODE -eq 0) { Invoke-Npm run build }
      if ($LASTEXITCODE -ne 0) { Fail "the build failed (see above)." }
      $tgz = Join-Path $dir (Invoke-Npm pack --silent --ignore-scripts | Select-Object -Last 1).Trim()
      Write-Step "Installing"
      try { Install-Global $tgz } finally { Remove-Item $tgz -ErrorAction SilentlyContinue }
    } finally {
      Pop-Location
    }
  }

  Write-Step "Checking Node.js"
  if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    if (Get-Command winget -ErrorAction SilentlyContinue) {
      Write-Host "Node.js not found. Installing Node.js LTS with winget..."
      winget install --id OpenJS.NodeJS.LTS -e --accept-source-agreements --accept-package-agreements --silent
      Update-SessionPath
    }
    if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
      Fail "Node.js $MinNode or newer is required. Install it from https://nodejs.org and run this again."
    }
  }
  $ver = [Version]((node --version).TrimStart("v"))
  if ($ver -lt $MinNode) { Fail "Node.js $ver found; Mendit needs $MinNode or newer. Update from https://nodejs.org" }
  Write-Host "Node.js $ver"

  $pkg = if ($PSScriptRoot) { Join-Path $PSScriptRoot "package.json" } else { "" }
  if ($pkg -and (Test-Path $pkg) -and ((Get-Content $pkg -Raw) -match '"name": "mendit-cli"')) {
    Install-FromSource $PSScriptRoot # running from a clone of the repository
  } else {
    $tag = $env:MENDIT_VERSION
    if (-not $tag) {
      Write-Step "Finding the latest release"
      try { $tag = (Invoke-RestMethod "https://api.github.com/repos/$Repo/releases/latest").tag_name } catch { $tag = $null }
    }
    if ($tag) {
      Write-Step "Installing Mendit $tag"
      Install-Global "https://github.com/$Repo/releases/download/$tag/mendit-cli-$($tag.TrimStart('v')).tgz"
    } else {
      # No release yet, so build the current source. ("npm install -g github:..." can't: npm leaves out the build tools.)
      Write-Step "No release found; downloading the source of $Repo"
      $tmp = Join-Path ([IO.Path]::GetTempPath()) "mendit-install-$([Guid]::NewGuid().ToString('N'))"
      New-Item -ItemType Directory $tmp | Out-Null
      try {
        try { Invoke-WebRequest "https://github.com/$Repo/archive/HEAD.zip" -OutFile "$tmp\source.zip" -UseBasicParsing }
        catch { Fail "couldn't download $Repo from GitHub: $($_.Exception.Message)" }
        Expand-Archive "$tmp\source.zip" "$tmp\source"
        Install-FromSource (Get-ChildItem "$tmp\source" -Directory | Select-Object -First 1).FullName
      } finally {
        Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue
      }
    }
  }

  Write-Step "Verifying"
  Update-SessionPath
  $bin = (Invoke-Npm prefix -g).Trim()
  $cmd = Join-Path $bin "mendit.cmd"
  if (-not (Test-Path $cmd)) { Fail "npm finished, but $cmd is missing. Check the messages above and run the installer again." }
  # PowerShell prefers mendit.ps1 over mendit.cmd, but Windows blocks script files by default. The .cmd always works.
  Remove-Item (Join-Path $bin "mendit.ps1") -ErrorAction SilentlyContinue
  & $cmd --version
  if ($LASTEXITCODE -ne 0) { Fail "Mendit was installed but doesn't start (see above)." }
  if (-not (Get-Command mendit -ErrorAction SilentlyContinue)) {
    Write-Host "One more step: add this folder to your PATH, then open a new terminal: $bin" -ForegroundColor Yellow
  }

  Write-Host ""
  Write-Host "Mendit is installed. Next steps:" -ForegroundColor Green
  Write-Host "  cd your-project"
  Write-Host "  mendit            # first run connects a model (API key or local Ollama)"
  Write-Host "  mendit doctor     # check your setup any time"
}
