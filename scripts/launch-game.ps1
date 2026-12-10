param(
    [int]$Port = 0
)

$ErrorActionPreference = 'Stop'

# Resolve port: explicit -Port parameter > $env:PORT > default 3000
if ($Port -le 0) {
    if ($env:PORT -and ($env:PORT -as [int]) -gt 0) {
        $Port = [int]$env:PORT
    } else {
        $Port = 3000
    }
}

$RepoRoot = Split-Path -Parent $PSScriptRoot
$ServerEntry = Join-Path $RepoRoot 'apps\server\dist\main.js'
$WebIndex = Join-Path $RepoRoot 'apps\web\dist\index.html'

if (-not (Test-Path -LiteralPath $ServerEntry) -or -not (Test-Path -LiteralPath $WebIndex)) {
    [Console]::Error.WriteLine("Build artifacts missing. Run 'pnpm build' first.")
    exit 1
}

function Find-AppBrowserExecutable {
    $candidates = [System.Collections.Generic.List[string]]::new()
    if (${env:ProgramFiles(x86)}) {
        $candidates.Add((Join-Path ${env:ProgramFiles(x86)} 'Microsoft\Edge\Application\msedge.exe'))
        $candidates.Add((Join-Path ${env:ProgramFiles(x86)} 'Google\Chrome\Application\chrome.exe'))
    }
    if ($env:ProgramFiles) {
        $candidates.Add((Join-Path $env:ProgramFiles 'Microsoft\Edge\Application\msedge.exe'))
        $candidates.Add((Join-Path $env:ProgramFiles 'Google\Chrome\Application\chrome.exe'))
    }
    if ($env:LocalAppData) {
        $candidates.Add((Join-Path $env:LocalAppData 'Microsoft\Edge\Application\msedge.exe'))
        $candidates.Add((Join-Path $env:LocalAppData 'Google\Chrome\Application\chrome.exe'))
    }

    foreach ($candidate in $candidates) {
        if ($candidate -and (Test-Path -LiteralPath $candidate)) {
            return $candidate
        }
    }

    foreach ($cmdName in @('msedge.exe', 'chrome.exe')) {
        $cmd = Get-Command -Name $cmdName -ErrorAction SilentlyContinue
        if ($cmd -and $cmd.Source) {
            return $cmd.Source
        }
    }

    return $null
}

$NodeCmd = Get-Command -Name 'node' -ErrorAction SilentlyContinue
if (-not $NodeCmd) {
    Write-Error "Node.js executable ('node') not found in PATH."
    exit 1
}

$TargetUrl = "http://127.0.0.1:$Port"
$RuntimeUrl = "$TargetUrl/api/v1/system/runtime"

$psi = [System.Diagnostics.ProcessStartInfo]::new()
$psi.FileName = $NodeCmd.Source
$psi.Arguments = "`"$ServerEntry`""
$psi.WorkingDirectory = $RepoRoot
$psi.UseShellExecute = $false
$psi.Environment['HOST'] = '127.0.0.1'
$psi.Environment['PORT'] = "$Port"
$psi.Environment['DEPLOYMENT_MODE'] = 'local_singleplayer'

$serverProc = [System.Diagnostics.Process]::new()
$serverProc.StartInfo = $psi

if (-not $serverProc.Start()) {
    Write-Error "Failed to start Airline Tycoon local process."
    exit 1
}

try {
    $ready = $false
    $deadline = (Get-Date).AddSeconds(30)

    while ((Get-Date) -lt $deadline) {
        if ($serverProc.HasExited) {
            Write-Error "Airline Tycoon exited unexpectedly during startup (exit code $($serverProc.ExitCode))."
            exit 1
        }

        try {
            $resp = Invoke-RestMethod -Uri $RuntimeUrl -Method Get -TimeoutSec 2
            if ($null -ne $resp) {
                $ready = $true
                break
            }
        } catch {
            Start-Sleep -Milliseconds 200
        }
    }

    if (-not $ready) {
        Write-Error "Timed out waiting for Airline Tycoon to become ready at $RuntimeUrl."
        exit 1
    }

    $browserExe = Find-AppBrowserExecutable
    if ($browserExe) {
        # Do NOT -Wait on the browser executable: on Windows, Edge (Startup Boost) / Chrome
        # often hands --app=... off to an existing broker process and exits 0 immediately.
        Start-Process -FilePath $browserExe -ArgumentList "--app=$TargetUrl" | Out-Null
    } else {
        Start-Process $TargetUrl | Out-Null
    }

    # Wait on the Node process lifecycle instead: it exits cleanly when the player clicks
    # Exit Game (POST /api/v1/system/exit), or is cleaned up in finally on Ctrl+C.
    while (-not $serverProc.HasExited) {
        $null = $serverProc.WaitForExit(250)
    }
} finally {
    if ($null -ne $serverProc -and -not $serverProc.HasExited) {
        try {
            $serverProc.Kill()
            $null = $serverProc.WaitForExit(3000)
        } catch {
            # Ignore cleanup errors if process already exited
        }
    }
    if ($null -ne $serverProc) {
        $serverProc.Dispose()
    }
}
