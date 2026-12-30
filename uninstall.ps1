#requires -Version 5.1
<#
.SYNOPSIS
  Uninstalls OpenCode Infinite (terminal).

.DESCRIPTION
  Stops the controller, removes the shim folder from your user PATH, removes the plugin entry
  from cli.json, deletes the installed plugin and app files. Your settings, used IP list and
  logs stay in %LOCALAPPDATA%\opencode-infinite-terminal unless -Purge is given.

  It never touches ~/.config/opencode/opencode.json.

.PARAMETER Purge
  Also delete %LOCALAPPDATA%\opencode-infinite-terminal (settings, token, logs, cached WARP/Tor
  state, the URnetwork account file). Cannot be undone.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\uninstall.ps1
#>
[CmdletBinding()]
param(
  [switch]$Purge
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version 2.0

$PluginEntry = "./plugins/opencode-infinite-terminal"
$ApiPort = 41081

function Write-Step([string]$Message) { Write-Host ("== " + $Message) }
function Write-Ok([string]$Message) { Write-Host ("   " + $Message) }

function Get-TextFile([string]$Path) {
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
  } catch { }
}

function Normalize-PathEntry([string]$Entry) {
  return $Entry.Trim().Trim('"').TrimEnd('\').ToLowerInvariant()
}

function Test-OurHealth($Health) {
  if (-not $Health) { return $false }
  if (-not ($Health -is [System.Management.Automation.PSCustomObject])) { return $false }
  $p = $Health.PSObject.Properties["name"]
  if (-not $p) { return $false }
  return ([string]$p.Value -eq "opencode-infinite-terminal")
}

$Root = Join-Path $env:LOCALAPPDATA "opencode-infinite-terminal"
$AppDir = Join-Path $Root "app"
$BinDir = Join-Path $Root "bin"
$UserConfig = Join-Path $env:USERPROFILE ".config\opencode"
$PluginDir = Join-Path $UserConfig "plugins\opencode-infinite-terminal"
$CliJson = Join-Path $UserConfig "cli.json"

if (-not (Test-Path -LiteralPath $Root)) {
  Write-Host "OpenCode Infinite Terminal is not installed (nothing at $Root)."
  # Still clean up PATH, cli.json and the plugin folder in case a previous run was interrupted.
}

# ---------------------------------------------------------------------------
# 1. Stop the controller
# ---------------------------------------------------------------------------
Write-Step "Stopping the controller"
$stopped = $false
$ctl = Join-Path $AppDir "controller\infinite-controller.mjs"
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if ((Test-Path -LiteralPath $ctl) -and $nodeCmd) {
  try {
    & $nodeCmd.Source $ctl stop | Out-Null
    $stopped = $true
  } catch { }
}
# If it is still answering, ask it to shut down with the token.
try {
  $health = Invoke-RestMethod -Uri ("http://127.0.0.1:" + $ApiPort + "/health") -TimeoutSec 2
  if (Test-OurHealth $health) {
    $tokenFile = Join-Path $Root "api-token"
    if (Test-Path -LiteralPath $tokenFile) {
      $token = (Get-TextFile $tokenFile).Trim()
      $headers = @{ Authorization = "Bearer $token" }
      try {
        Invoke-RestMethod -Uri ("http://127.0.0.1:" + $ApiPort + "/shutdown") -Method Post -Headers $headers -ContentType "application/json" -Body "{}" -TimeoutSec 5 | Out-Null
      } catch { }
    }
    Start-Sleep -Milliseconds 800
  }
} catch { }
# Last resort: the pid file, only when the process really is our controller.
$pidFile = Join-Path $Root "controller.pid"
if (Test-Path -LiteralPath $pidFile) {
  try {
    $info = (Get-TextFile $pidFile) | ConvertFrom-Json
    $pidProp = $null
    if ($info) { $pidProp = $info.PSObject.Properties["pid"] }
    if ($pidProp -and $pidProp.Value) {
      $targetId = [int]$pidProp.Value
      $isOurs = $false
      try {
        # Only a process whose command line is our controller is ever stopped (a stale pid may be reused).
        $ci = Get-CimInstance Win32_Process -Filter ("ProcessId=" + $targetId) -ErrorAction SilentlyContinue
        if ($ci -and $ci.CommandLine) {
          $isOurs = ([string]$ci.CommandLine -match "infinite-controller\.mjs")
        }
      } catch { }
      if ($isOurs) {
        Stop-Process -Id $targetId -Force -ErrorAction SilentlyContinue
        $stopped = $true
      }
    }
  } catch { }
}
try {
  $still = Invoke-RestMethod -Uri ("http://127.0.0.1:" + $ApiPort + "/health") -TimeoutSec 2
  if (Test-OurHealth $still) { Write-Host "   WARNING: the controller is still answering on 127.0.0.1:$ApiPort. Stop it with: opencode-infinite stop" }
  else { Write-Ok "stopped" }
} catch {
  Write-Ok "stopped"
}

# ---------------------------------------------------------------------------
# 2. Remove our folder from the user PATH
# ---------------------------------------------------------------------------
Write-Step "Removing the shim folder from the user PATH"
try {
  $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey("Environment", $false)
  if (-not $key) {
    Write-Ok "no user PATH (nothing to do)"
  } elseif (@($key.GetValueNames()) -notcontains "Path") {
    $key.Close()
    Write-Ok "no user PATH (nothing to do)"
  } else {
    $raw = $key.GetValue("Path", "", [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
    $kind = $key.GetValueKind("Path")
    $key.Close()
    if (($kind -ne [Microsoft.Win32.RegistryValueKind]::String) -and ($kind -ne [Microsoft.Win32.RegistryValueKind]::ExpandString)) {
      $kind = [Microsoft.Win32.RegistryValueKind]::ExpandString
    }
    $parts = @([string]$raw -split ';' | Where-Object { $_.Trim() -ne '' })
    $binNorm = Normalize-PathEntry $BinDir
    $keep = @($parts | Where-Object { (Normalize-PathEntry $_) -ne $binNorm })
    if ($keep.Count -ne $parts.Count) {
      $wkey = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey("Environment", $true)
      $wkey.SetValue("Path", ($keep -join ';'), $kind)
      $wkey.Close()
      Send-EnvironmentChanged
      Write-Ok "removed $BinDir"
    } else {
      Write-Ok "not on PATH (nothing to do)"
    }
  }
} catch {
  Write-Host ("   WARNING: could not update the PATH: " + $_.Exception.Message)
}

# ---------------------------------------------------------------------------
# 3. Remove the plugin entry from cli.json
# ---------------------------------------------------------------------------
Write-Step "Removing the plugin entry from cli.json"
if (Test-Path -LiteralPath $CliJson) {
  try {
    $text = Get-TextFile $CliJson
    $cfg = $null
    if ($text.Trim()) { $cfg = $text | ConvertFrom-Json }
    if ($cfg -and ($cfg.PSObject.Properties.Match("plugins").Count -gt 0)) {
      $current = @()
      if ($cfg.plugins) { $current = @($cfg.plugins) }
      $keep = @($current | Where-Object { [string]$_ -ne $PluginEntry })
      if ($keep.Count -ne $current.Count) {
        $stamp = Get-Date -Format "yyyyMMdd-HHmmss-fff"
        Copy-Item -LiteralPath $CliJson -Destination "$CliJson.bak-infinite-terminal-$stamp" -Force
        if ($keep.Count -eq 0) {
          $cfg.PSObject.Properties.Remove("plugins")
        } else {
          $cfg.plugins = $keep
        }
        Write-TextFile $CliJson ($cfg | ConvertTo-Json -Depth 20)
        Write-Ok "removed $PluginEntry"
      } else {
        Write-Ok "not listed (nothing to do)"
      }
    } else {
      Write-Ok "no plugins list (nothing to do)"
    }
  } catch {
    Write-Host ("   WARNING: could not edit cli.json: " + $_.Exception.Message)
  }
} else {
  Write-Ok "no cli.json (nothing to do)"
}

# ---------------------------------------------------------------------------
# 4. Remove the plugin folder
# ---------------------------------------------------------------------------
Write-Step "Removing the plugin folder"
$ocRunning = @(Get-Process -Name "opencode" -ErrorAction SilentlyContinue).Count
if ($ocRunning -gt 0) {
  Write-Host ("   Note: " + $ocRunning + " OpenCode process(es) are still running. Close open OpenCode windows to finish uninstalling.")
}
if (Test-Path -LiteralPath $PluginDir) {
  Remove-Item -LiteralPath $PluginDir -Recurse -Force
  Write-Ok "removed $PluginDir"
} else {
  Write-Ok "not present"
}

# ---------------------------------------------------------------------------
# 5. Remove the installed files (and optionally the settings)
# ---------------------------------------------------------------------------
Write-Step "Removing the installed files"
foreach ($dir in @($AppDir, $BinDir)) {
  if (Test-Path -LiteralPath $dir) {
    try {
      Remove-Item -LiteralPath $dir -Recurse -Force
      Write-Ok "removed $dir"
    } catch {
      Write-Host ("   WARNING: could not remove $dir : " + $_.Exception.Message + " (close opencode and run uninstall again)")
    }
  }
}

if ($Purge) {
  Write-Step "Purging settings and cached state"
  try {
    Remove-Item -LiteralPath $Root -Recurse -Force -ErrorAction Stop
    Write-Ok "removed $Root"
  } catch {
    Write-Host ("   WARNING: could not remove $Root : " + $_.Exception.Message)
  }
} else {
  Write-Ok "settings kept in $Root (run uninstall.ps1 -Purge to delete them)"
}

Write-Host ""
Write-Host "OpenCode Infinite Terminal is uninstalled."
Write-Host "Open a new terminal window so the updated PATH is picked up."
Write-Host ""
