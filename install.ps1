# SPDX-License-Identifier: AGPL-3.0-or-later
#
# Installs Hush, the self-hosted secrets vault, on Windows (x64).
#
#   irm https://raw.githubusercontent.com/wave3k/hush/main/install.ps1 | iex
#
# What it does, and nothing else:
#   1. downloads hush-windows-x64.exe and SHA256SUMS from the GitHub release;
#   2. checks the binary against SHA256SUMS and stops if they differ;
#   3. puts it in %LOCALAPPDATA%\Programs\Hush as hush.exe;
#   4. adds that folder to your user PATH (not the machine PATH).
#
# It never asks for administrator rights.
#
# Options, as environment variables:
#   HUSH_VERSION         version to install, e.g. 0.2.5 (default: the latest release)
#   HUSH_INSTALL_DIR     where to put hush.exe
#   HUSH_NO_MODIFY_PATH  set to 1 to leave your PATH alone
#
# The checksum proves the download matches the release page. To check that the
# repository's own workflow built it, run, with the GitHub CLI:
#   gh attestation verify <file> --repo wave3k/hush
#
# HUSH_BASE_URL replaces the release address (tests use it). Do not set it
# unless you know why.

function Install-Hush {
  # Set inside the function so that, piped to iex, they do not outlive the install.
  $ErrorActionPreference = 'Stop'
  # Invoke-WebRequest is very slow in Windows PowerShell 5.1 while it draws its progress bar.
  $ProgressPreference = 'SilentlyContinue'
  $repo = 'wave3k/hush'

  # ------------------------------------------------------------ platform

  $arch = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
  if ($arch -ne 'AMD64') {
    throw "unsupported architecture: $arch. Only Windows x64 has a native build for now."
  }
  $asset = 'hush-windows-x64.exe'

  # ------------------------------------------------------------ where from

  $version = "$env:HUSH_VERSION".TrimStart('v')
  if ($env:HUSH_BASE_URL) {
    $base = $env:HUSH_BASE_URL.TrimEnd('/')
  } elseif ($version) {
    $base = "https://github.com/$repo/releases/download/v$version"
  } else {
    $base = "https://github.com/$repo/releases/latest/download"
  }

  # ------------------------------------------------------------ where to

  if ($env:HUSH_INSTALL_DIR) {
    $dir = $env:HUSH_INSTALL_DIR
  } elseif ($env:LOCALAPPDATA) {
    $dir = Join-Path $env:LOCALAPPDATA 'Programs\Hush'
  } else {
    throw 'LOCALAPPDATA is not set: use HUSH_INSTALL_DIR'
  }

  # Windows PowerShell 5.1 may not offer TLS 1.2 by default, which GitHub requires.
  try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
  } catch { }

  $tmp = Join-Path ([IO.Path]::GetTempPath()) ('hush-install-' + [Guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Path $tmp | Out-Null
  try {
    $label = if ($version) { "$asset, $version" } else { $asset }
    Write-Host "Installing Hush ($label) to $dir"

    # ---------------------------------------------------------- download

    $binary = Join-Path $tmp $asset
    $sums = Join-Path $tmp 'SHA256SUMS'
    try {
      Invoke-WebRequest -UseBasicParsing -Uri "$base/$asset" -OutFile $binary
    } catch {
      throw "could not download $base/$asset (no release for this platform yet?)"
    }
    try {
      Invoke-WebRequest -UseBasicParsing -Uri "$base/SHA256SUMS" -OutFile $sums
    } catch {
      throw "could not download $base/SHA256SUMS"
    }

    # ---------------------------------------------------------- check

    $expected = $null
    foreach ($line in Get-Content -LiteralPath $sums) {
      $parts = $line.Trim() -split '\s+', 2
      if ($parts.Count -eq 2 -and ($parts[1] -eq $asset -or $parts[1] -eq "*$asset")) {
        $expected = $parts[0].ToLowerInvariant()
        break
      }
    }
    if (-not $expected) { throw "$asset is not listed in SHA256SUMS" }

    # .NET rather than Get-FileHash: it needs no PowerShell module to be loaded.
    $sha = [System.Security.Cryptography.SHA256]::Create()
    $stream = [System.IO.File]::OpenRead($binary)
    try {
      $actual = ([BitConverter]::ToString($sha.ComputeHash($stream)) -replace '-', '').ToLowerInvariant()
    } finally {
      $stream.Dispose()
      $sha.Dispose()
    }
    if ($actual -ne $expected) {
      throw "checksum mismatch for $asset (expected $expected, got $actual): nothing was installed"
    }
    Write-Host "Checksum OK ($actual)"

    # ---------------------------------------------------------- install

    New-Item -ItemType Directory -Force -Path $dir | Out-Null
    $target = Join-Path $dir 'hush.exe'
    # Written next to the destination, then renamed: a half-copied hush is never left in place.
    $staged = Join-Path $dir ('.hush.new.' + [Guid]::NewGuid().ToString('N') + '.exe')
    Copy-Item -LiteralPath $binary -Destination $staged
    try {
      Move-Item -LiteralPath $staged -Destination $target -Force
    } catch {
      Remove-Item -LiteralPath $staged -Force -ErrorAction SilentlyContinue
      throw "cannot replace $target. If Hush is running, close it and run 'hush daemon stop', then try again."
    }

    $installed = $null
    try { $installed = (& $target --version 2>$null | Select-Object -First 1) } catch { }
    if (-not $installed) { throw "installed, but $target does not run on this system" }
    Write-Host "Installed hush $installed at $target"

    # ---------------------------------------------------------- PATH

    $onPath = ($env:Path -split ';') -contains $dir
    if (-not $onPath) {
      if ($env:HUSH_NO_MODIFY_PATH -eq '1') {
        Write-Host ''
        Write-Host "$dir is not in your PATH. Add it, or run hush by its full path."
      } else {
        $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
        if (-not (($userPath -split ';') -contains $dir)) {
          $newPath = if ($userPath) { "$userPath;$dir" } else { $dir }
          [Environment]::SetEnvironmentVariable('Path', $newPath, 'User')
        }
        $env:Path = "$env:Path;$dir"
        Write-Host ''
        Write-Host "Added $dir to your user PATH. Open a new terminal to use 'hush' there."
      }
    }

    Write-Host ''
    Write-Host "Next: run 'hush' to open the terminal interface and create your vault."
  } finally {
    Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
  }
}

try {
  Install-Hush
} catch {
  # A terminating error: as a file the exit code is 1; piped to iex, the message
  # is shown and the user's window stays open (`exit` would close it).
  Write-Error "hush install: $($_.Exception.Message)" -ErrorAction Stop
}
