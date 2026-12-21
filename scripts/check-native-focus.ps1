param([Parameter(Mandatory = $true)][string]$PluginDirectory)
$ErrorActionPreference = 'Stop'

# Only record process IDs in memory. Never activate a window, inspect its title
# or capture the user's screen. Compare only against the test browser PIDs.
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Threading;
public sealed class NativeFocusSampler {
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);
    volatile bool done;
    readonly Thread thread;
    public readonly HashSet<uint> Seen = new HashSet<uint>();
    public int Samples;
    public NativeFocusSampler() {
        thread = new Thread(() => {
            while (!done) {
                uint pid;
                if (GetWindowThreadProcessId(GetForegroundWindow(), out pid) != 0 && pid != 0) {
                    Seen.Add(pid);
                    Samples++;
                }
                Thread.Sleep(10);
            }
        });
        thread.IsBackground = true;
        thread.Start();
    }
    public void Stop() { done = true; thread.Join(); }
}
'@

$sampler = [NativeFocusSampler]::new()
$browserIds = [System.Collections.Generic.HashSet[uint32]]::new()
try {
    & node --no-addons (Join-Path $PSScriptRoot 'smoke-native.mjs') $PluginDirectory | ForEach-Object {
        if ($_ -match '^Native browser PID (\d+)$') { [void]$browserIds.Add([uint32]$Matches[1]) }
        Write-Output $_
    }
    $exitCode = $LASTEXITCODE
} finally {
    $sampler.Stop()
}
if ($browserIds.Count -eq 0) { throw 'No test browser PID recorded. Focus monitoring is inconclusive.' }
$browserIds.IntersectWith($sampler.Seen)
Write-Output "Foreground samples $($sampler.Samples), test browser PIDs seen in foreground $($browserIds.Count)"
if ($browserIds.Count -ne 0) { throw 'A native browser took foreground focus during automation.' }
if ($sampler.Samples -eq 0) { Write-Warning 'No foreground desktop observed. Verify focus on an interactive machine.' }
if ($exitCode -ne 0) { throw "Native smoke failed with exit code $exitCode" }
