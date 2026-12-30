#requires -Version 5.1
<#
.SYNOPSIS
  Installs OpenCode Infinite (terminal): egress controller, TUI plugin and the opencode shim.

.DESCRIPTION
  Copies the controller, plugin and launcher into %LOCALAPPDATA%\opencode-infinite-terminal\app,
  installs the TUI plugin into ~/.config/opencode/plugins/opencode-infinite-terminal and adds it
  to cli.json (backing cli.json up first), prepends the shim folder to your user PATH, copies
  wireproxy.exe (WARP's tunnel) and starts the controller.

  It never touches ~/.config/opencode/opencode.json.

.PARAMETER NoPath
  Do not change the user PATH.

.PARAMETER NoStart
  Do not start the controller after installing.

.PARAMETER NoWireproxy
  Skip copying or downloading wireproxy.exe (WARP's built-in tunnel will be unavailable).

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\install.ps1
#>
[CmdletBinding()]
param(
  [switch]$NoPath,
  [switch]$NoStart,
  [switch]$NoWireproxy
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version 2.0

# Pinned upstream: wireproxy v1.1.3.
$WireproxyExeSha256 = "B176B561FD8BF15D828FCAB484CFD5B4FB941CB9F61807901CA64B955AF27E1F"
$WireproxyArchiveSha256 = "BCE041EA9FE0F8A3351301DCBE29CDF6A523BB25CF9C62F17EBB5699A8051D0F"
$WireproxyUrl = "https://github.com/windtf/wireproxy/releases/download/v1.1.3/wireproxy_windows_amd64.tar.gz"
$PluginEntry = "./plugins/opencode-infinite-terminal"
$ApiPort = 41081

function Write-Step([string]$Message) { Write-Host ("== " + $Message) }
function Write-Ok([string]$Message) { Write-Host ("   " + $Message) }

function Get-Sha256([string]$Path) {
  return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToUpperInvariant()
}

function Get-TextFile([string]$Path) {
  # Plain UTF-8 read that tolerates a BOM.
  return [System.IO.File]::ReadAllText($Path, [System.Text.Encoding]::UTF8)
}

function Write-TextFile([string]$Path, [string]$Text) {
  $utf8 = New-Object System.Text.UTF8Encoding($false)
  [System.IO.File]::WriteAllText($Path, $Text, $utf8)
}

function Send-EnvironmentChanged {
  try {
    if (-not ("OcInf.Native" -as [type])) {
      Add-Type -Namespace OcInf -Name Native -MemberDefinition @'
[DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Auto)]
public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint Msg, UIntPtr wParam, string lParam, uint fuFlags, uint uTimeout, out UIntPtr lpdwResult);
'@
    }
    $result = [UIntPtr]::Zero
    [OcInf.Native]::SendMessageTimeout([IntPtr]0xffff, 0x001A, [UIntPtr]::Zero, "Environment", 2, 3000, [ref]$result) | Out-Null
  } catch {
    # Broadcasting is best effort; new logins pick the value up anyway.
  }
}

function Get-UserPathParts {
  $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey("Environment", $false)
  if (-not $key) { return @{ Value = ""; Kind = [Microsoft.Win32.RegistryValueKind]::ExpandString } }
  $names = @($key.GetValueNames())
  if ($names -notcontains "Path") {
    $key.Close()
    return @{ Value = ""; Kind = [Microsoft.Win32.RegistryValueKind]::ExpandString }
  }
  $raw = $key.GetValue("Path", "", [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
  $kind = $key.GetValueKind("Path")
  $key.Close()
  if (($kind -ne [Microsoft.Win32.RegistryValueKind]::String) -and ($kind -ne [Microsoft.Win32.RegistryValueKind]::ExpandString)) {
    $kind = [Microsoft.Win32.RegistryValueKind]::ExpandString
  }
  return @{ Value = [string]$raw; Kind = $kind }
}

function Set-UserPath([string]$Value, $Kind) {
  $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey("Environment", $true)
  if (-not $key) { throw "Cannot open HKCU\Environment for writing." }
  $key.SetValue("Path", $Value, $Kind)
  $key.Close()
}

function Normalize-PathEntry([string]$Entry) {
  return $Entry.Trim().Trim('"').TrimEnd('\').ToLowerInvariant()
}

# ---------------------------------------------------------------------------
# 0. Sources and Node.js
# ---------------------------------------------------------------------------
$Src = $PSScriptRoot
if (-not $Src) { $Src = Split-Path -Parent $MyInvocation.MyCommand.Path }
foreach ($need in @("controller\infinite-controller.mjs", "plugin\tui.tsx", "plugin\lib.mjs", "bin\opencode.cmd", "bin\opencode-infinite.cmd", "package.json")) {
  if (-not (Test-Path -LiteralPath (Join-Path $Src $need))) {
    throw "This does not look like the opencode-infinite-terminal folder (missing $need). Run install.ps1 from the folder that contains controller\, plugin\ and bin\."
  }
}

Write-Step "Checking Node.js"
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
  throw "Node.js 20 or newer is required. Install it from https://nodejs.org and run install.ps1 again."
}
$nodeVersion = (& $nodeCmd.Source --version 2>$null)
if (-not $nodeVersion) { $nodeVersion = "v0" }
$nodeMajor = 0
[void][int]::TryParse((($nodeVersion -replace '^v', '') -split '\.')[0], [ref]$nodeMajor)
if ($nodeMajor -lt 20) {
  throw "Node.js 20 or newer is required (found $nodeVersion at $($nodeCmd.Source))."
}
Write-Ok "node $nodeVersion ($($nodeCmd.Source))"

$pkg = Get-Content -LiteralPath (Join-Path $Src "package.json") -Raw | ConvertFrom-Json
$Version = "0.1.0"
$versionProp = $pkg.PSObject.Properties["version"]
if ($versionProp -and $versionProp.Value) { $Version = [string]$versionProp.Value }

# ---------------------------------------------------------------------------
# 1. Copy the app
# ---------------------------------------------------------------------------
$Root = Join-Path $env:LOCALAPPDATA "opencode-infinite-terminal"
$AppDir = Join-Path $Root "app"
$BinDir = Join-Path $Root "bin"
$UserConfig = Join-Path $env:USERPROFILE ".config\opencode"
$PluginDir = Join-Path $UserConfig "plugins\opencode-infinite-terminal"
$CliJson = Join-Path $UserConfig "cli.json"

# Validate cli.json before anything on disk changes.
if (Test-Path -LiteralPath $CliJson) {
  $preCli = Get-TextFile $CliJson
  if ($preCli.Trim()) {
    try { $null = $preCli | ConvertFrom-Json } catch {
      throw "cli.json is not valid JSON ($CliJson). Fix it by hand and run install.ps1 again. Nothing was changed."
    }
  }
}

Write-Step "Copying the controller, plugin and launchers to $AppDir"
New-Item -ItemType Directory -Force -Path $Root | Out-Null
if (Test-Path -LiteralPath $AppDir) {
  try { Remove-Item -LiteralPath $AppDir -Recurse -Force -ErrorAction Stop } catch {
    throw "Could not replace $AppDir ($($_.Exception.Message)). Close OpenCode, then run install.ps1 again."
  }
}
New-Item -ItemType Directory -Force -Path $AppDir | Out-Null
foreach ($item in @("controller", "plugin", "package.json")) {
  Copy-Item -LiteralPath (Join-Path $Src $item) -Destination (Join-Path $AppDir $item) -Recurse -Force
}
New-Item -ItemType Directory -Force -Path $BinDir | Out-Null
# The launchers live in bin\ (the folder that goes on PATH), next to wireproxy.exe.
Copy-Item -LiteralPath (Join-Path $Src "bin\opencode.cmd") -Destination (Join-Path $BinDir "opencode.cmd") -Force
Copy-Item -LiteralPath (Join-Path $Src "bin\opencode-infinite.cmd") -Destination (Join-Path $BinDir "opencode-infinite.cmd") -Force
Write-Ok "app version $Version"

# ---------------------------------------------------------------------------
# 2. Install the TUI plugin
# ---------------------------------------------------------------------------
Write-Step "Installing the TUI plugin into $PluginDir"
New-Item -ItemType Directory -Force -Path $UserConfig | Out-Null
if (Test-Path -LiteralPath $PluginDir) {
  try { Remove-Item -LiteralPath $PluginDir -Recurse -Force -ErrorAction Stop } catch {
    throw "Could not replace $PluginDir ($($_.Exception.Message)). Close OpenCode, then run install.ps1 again."
  }
}
New-Item -ItemType Directory -Force -Path $PluginDir | Out-Null
Copy-Item -LiteralPath (Join-Path $Src "plugin\tui.tsx") -Destination (Join-Path $PluginDir "tui.tsx") -Force
Copy-Item -LiteralPath (Join-Path $Src "plugin\lib.mjs") -Destination (Join-Path $PluginDir "lib.mjs") -Force
Write-Ok "tui.tsx and lib.mjs copied"

# ---------------------------------------------------------------------------
# 3. Enable the plugin in cli.json (never opencode.json)
# ---------------------------------------------------------------------------
Write-Step "Enabling the plugin in cli.json"
$cliBackup = ""
$cliNote = ""
if (Test-Path -LiteralPath $CliJson) {
  $cliText = Get-TextFile $CliJson
} else {
  $cliText = "{`n}`n"
}
$cliCfg = $null
try {
  if ($cliText.Trim()) { $cliCfg = $cliText | ConvertFrom-Json } else { $cliCfg = New-Object PSObject }
} catch {
  throw "cli.json is not valid JSON ($CliJson). Fix it by hand and run install.ps1 again. Nothing was changed."
}
if (-not $cliCfg) { $cliCfg = New-Object PSObject }

$existingPlugins = @()
$hasPluginsProp = $false
if ($cliCfg.PSObject.Properties.Match("plugins").Count -gt 0) {
  $hasPluginsProp = $true
  if ($cliCfg.plugins) { $existingPlugins = @($cliCfg.plugins) }
}
$already = $false
foreach ($p in $existingPlugins) { if ([string]$p -eq $PluginEntry) { $already = $true } }

if ($already) {
  $cliNote = "plugin entry already present"
  Write-Ok $cliNote
} else {
  if (Test-Path -LiteralPath $CliJson) {
    $stamp = Get-Date -Format "yyyyMMdd-HHmmss-fff"
    $cliBackup = "$CliJson.bak-infinite-terminal-$stamp"
    Copy-Item -LiteralPath $CliJson -Destination $cliBackup -Force
  }
  $newPlugins = @($existingPlugins) + @($PluginEntry)
  if ($hasPluginsProp) {
    $cliCfg.plugins = $newPlugins
  } else {
    $cliCfg | Add-Member -NotePropertyName "plugins" -NotePropertyValue $newPlugins -Force
  }
  $json = $cliCfg | ConvertTo-Json -Depth 20
  Write-TextFile $CliJson $json
  if ($cliBackup) { $cliNote = "added; backup at $([System.IO.Path]::GetFileName($cliBackup))" } else { $cliNote = "added (cli.json was created)" }
  Write-Ok $cliNote
}

# ---------------------------------------------------------------------------
# 4. PATH: our shim folder first in the user PATH
# ---------------------------------------------------------------------------
Write-Step "Updating the user PATH"
$pathAdded = $false
$pathChanged = $false
if ($NoPath) {
  Write-Ok "skipped (-NoPath)"
} else {
  $up = Get-UserPathParts
  $parts = @($up.Value -split ';' | Where-Object { $_.Trim() -ne '' })
  $binNorm = Normalize-PathEntry $BinDir
  $identical = @($parts | Where-Object { (Normalize-PathEntry $_) -eq $binNorm }).Count -gt 0
  $first = ""
  if ($parts.Count -gt 0) { $first = Normalize-PathEntry $parts[0] }
  if ($identical) {
    if ($first -ne $binNorm) {
      # Move our entry to the front so it wins over other opencode shims.
      $rest = @($parts | Where-Object { (Normalize-PathEntry $_) -ne $binNorm })
      $newValue = (@($BinDir) + $rest) -join ';'
      Set-UserPath $newValue $up.Kind
      $pathChanged = $true
      Write-Ok "moved $BinDir to the front"
    } else {
      Write-Ok "already first on PATH"
    }
  } else {
    $newValue = (@($BinDir) + $parts) -join ';'
    Set-UserPath $newValue $up.Kind
    $pathChanged = $true
    $pathAdded = $true
    Write-Ok "prepended $BinDir"
  }
  if ($pathChanged) { Send-EnvironmentChanged }
}

# ---------------------------------------------------------------------------
# 5. wireproxy.exe (WARP's built-in tunnel)
# ---------------------------------------------------------------------------
Write-Step "Installing wireproxy.exe (Cloudflare WARP tunnel helper)"
$wireproxyDest = Join-Path $BinDir "wireproxy.exe"
$wireproxyNote = "missing"
if ($NoWireproxy) {
  $wireproxyNote = "skipped (-NoWireproxy)"
  Write-Ok "skipped (-NoWireproxy)"
} elseif ((Test-Path -LiteralPath $wireproxyDest) -and ((Get-Sha256 $wireproxyDest) -eq $WireproxyExeSha256)) {
  $wireproxyNote = "already installed"
  Write-Ok "already present and verified"
} else {
  $copied = $false
  if (-not $copied) {
    $tmpBase = Join-Path $env:TEMP "opencode"
    New-Item -ItemType Directory -Force -Path $tmpBase | Out-Null
    $tmp = Join-Path $tmpBase ("oc-inf-wireproxy-" + [System.Guid]::NewGuid().ToString("N"))
    try {
      New-Item -ItemType Directory -Force -Path $tmp | Out-Null
      $archive = Join-Path $tmp "wireproxy_windows_amd64.tar.gz"
      $curl = Get-Command curl.exe -ErrorAction SilentlyContinue
      if ($curl) {
        & $curl.Source -fsSL --retry 2 -o $archive $WireproxyUrl
        if ($LASTEXITCODE -ne 0) { throw "curl failed with exit code $LASTEXITCODE" }
      } else {
        try { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 } catch { }
        Invoke-WebRequest -Uri $WireproxyUrl -OutFile $archive -UseBasicParsing
      }
      if ((Get-Sha256 $archive) -ne $WireproxyArchiveSha256) {
        throw "the downloaded archive does not match the pinned SHA-256"
      }
      $tar = Get-Command tar.exe -ErrorAction SilentlyContinue
      if (-not $tar) { throw "tar.exe was not found to unpack the archive" }
      & $tar.Source -xzf $archive -C $tmp
      if ($LASTEXITCODE -ne 0) { throw "tar failed with exit code $LASTEXITCODE" }
      $exe = Get-ChildItem -LiteralPath $tmp -Recurse -Filter "wireproxy.exe" | Select-Object -First 1
      if (-not $exe) { throw "the archive had no wireproxy.exe" }
      if ((Get-Sha256 $exe.FullName) -ne $WireproxyExeSha256) {
        throw "the unpacked wireproxy.exe does not match the pinned SHA-256"
      }
      Copy-Item -LiteralPath $exe.FullName -Destination $wireproxyDest -Force
      $copied = $true
      $wireproxyNote = "downloaded (sha256 verified)"
      Write-Ok "downloaded v1.1.3 (sha256 verified)"
    } catch {
      Write-Host ("   WARNING: wireproxy.exe was not installed: " + $_.Exception.Message)
      Write-Host "   WARP's built-in tunnel will be unavailable; other modes still work."
      $wireproxyNote = "failed: " + $_.Exception.Message
    } finally {
      try { Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue } catch { }
    }
  }
}

# ---------------------------------------------------------------------------
# 6. Start the controller and check it answers
# ---------------------------------------------------------------------------
Write-Step "Starting the OpenCode Infinite controller"
$healthOk = $false
if ($NoStart) {
  Write-Ok "skipped (-NoStart)"
} else {
  $ctl = Join-Path $AppDir "controller\infinite-controller.mjs"
  # Restart a controller left over from an older install so the new files are used.
  # Wait until the old one has actually released its ports (stop can take a few
  # seconds); otherwise ensure could race it and fail to bind.
  & $nodeCmd.Source $ctl stop 2>$null | Out-Null
  for ($i = 0; $i -lt 30; $i++) {
    $stillUp = $false
    try {
      $h = Invoke-RestMethod -Uri ("http://127.0.0.1:" + $ApiPort + "/health") -TimeoutSec 1
      if ($h -and $h.ok) { $stillUp = $true }
    } catch { $stillUp = $false }
    if (-not $stillUp) { break }
    Start-Sleep -Milliseconds 250
  }
  & $nodeCmd.Source $ctl ensure
  if ($LASTEXITCODE -ne 0) {
    Write-Host "   WARNING: the controller did not start. Run 'opencode-infinite status' for details, or check $Root\controller.log."
  } else {
    try {
      $health = Invoke-RestMethod -Uri ("http://127.0.0.1:" + $ApiPort + "/health") -TimeoutSec 5
      $okProp = $null; $nameProp = $null; $pidProp = $null
      if ($health -and ($health -is [System.Management.Automation.PSCustomObject])) {
        $okProp = $health.PSObject.Properties["ok"]
        $nameProp = $health.PSObject.Properties["name"]
        $pidProp = $health.PSObject.Properties["pid"]
      }
      if ($okProp -and $okProp.Value -and $nameProp -and ([string]$nameProp.Value -eq "opencode-infinite-terminal")) {
        $healthOk = $true
        $hpid = "unknown"
        if ($pidProp -and $pidProp.Value) { $hpid = $pidProp.Value }
        Write-Ok ("controller running (pid " + $hpid + ")")
      } else {
        Write-Host ("   WARNING: 127.0.0.1:" + $ApiPort + " answered, but it is not the OpenCode Infinite controller.")
      }
    } catch {
      Write-Host ("   WARNING: health check failed: " + $_.Exception.Message)
    }
  }
}

# ---------------------------------------------------------------------------
# 7. Record what was installed
# ---------------------------------------------------------------------------
$installInfo = [ordered]@{
  version = $Version
  installedAt = (Get-Date).ToString("o")
  appDir = $AppDir
  binDir = $BinDir
  pluginDir = $PluginDir
  cliJsonEntry = $PluginEntry
  cliJsonBackup = $cliBackup
  pathChanged = $pathChanged
  pathAdded = $pathAdded
  wireproxy = $wireproxyNote
  node = [string]$nodeVersion
}
try {
  Write-TextFile (Join-Path $Root "install.json") ($installInfo | ConvertTo-Json -Depth 5)
} catch {
  Write-Host ("   WARNING: could not write install.json: " + $_.Exception.Message)
}

# ---------------------------------------------------------------------------
# Done
# ---------------------------------------------------------------------------
Write-Host ""
Write-Host "OpenCode Infinite Terminal $Version is installed."
Write-Host ""
Write-Host "  opencode            launches OpenCode through the Infinite controller"
Write-Host "  opencode-infinite   status | ensure | stop | serve"
Write-Host "  /infinite           inside OpenCode: Status, Change IP, Connection, Settings"
Write-Host "  Ctrl+Alt+I          opens the same menu"
Write-Host ""
if ($pathChanged -and -not $NoPath) {
  Write-Host "Open a NEW terminal window so the updated PATH is picked up."
}
Write-Host "If you use PowerShell, keep using your normal profile; the shim is a .cmd file, so Windows PowerShell and cmd both find it."
Write-Host ""
