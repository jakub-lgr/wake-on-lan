# Runs the tests, then builds WakeOnLAN.exe (web UI in src\, Rust in src-tauri\).
#
#   .\build.ps1                 -> testing\WakeOnLAN.exe (your local test copy)
#   .\build.ps1 -OutDir dist    -> dist\WakeOnLAN.exe    (used by the release workflow)
#   .\build.ps1 -SkipTests      -> build only
#
# Needs Rust and the Visual Studio C++ Build Tools, and Node.js for the UI tests (they are
# skipped with a warning if Node.js isn't installed). Build output goes to src-tauri\target\
# (ignored by git), which is kept so later builds are fast.
param([string]$OutDir = "testing", [switch]$SkipTests)

$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot

if (-not $SkipTests) {
    Write-Host "Running Rust tests..."
    cargo test --release --manifest-path src-tauri\Cargo.toml
    if ($LASTEXITCODE) { throw "Rust tests failed, nothing was built" }

    if (Get-Command node -ErrorAction SilentlyContinue) {
        Write-Host "Running UI tests..."
        node --test "tests/*.test.js"
        if ($LASTEXITCODE) { throw "UI tests failed, nothing was built" }
    }
    else {
        Write-Warning "Node.js isn't installed, so the UI tests were skipped."
    }
}

cargo build --release --manifest-path src-tauri\Cargo.toml
if ($LASTEXITCODE) { throw "Build failed" }

New-Item -ItemType Directory -Force $OutDir | Out-Null
try {
    Copy-Item "src-tauri\target\release\wakeonlan.exe" (Join-Path $OutDir "WakeOnLAN.exe") -Force
}
catch {
    throw "Couldn't copy the exe. Is WakeOnLAN.exe in $OutDir still running?"
}

Write-Host "Done: $(Resolve-Path $OutDir)\WakeOnLAN.exe"
