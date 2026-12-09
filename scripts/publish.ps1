<#  publish.ps1 - push this project to GitHub.  #>
$ErrorActionPreference = 'Continue'
$ProgressPreference    = 'SilentlyContinue'
Set-Location (Split-Path $PSScriptRoot -Parent)

$remote = 'https://github.com/Tawanda98/garmin-mcp.git'

function Fail($t) { Write-Host ""; Write-Host "FAILED: $t" -ForegroundColor Red; exit 1 }

if (-not (& git --version 2>$null)) {
    Fail "Git isn't installed. Get it from https://git-scm.com/download/win"
}

if (-not (& git config user.email)) {
    Write-Host "Git needs to know who you are (one time only)." -ForegroundColor Cyan
    $email = Read-Host "  Your GitHub email"
    $name  = Read-Host "  Your name"
    & git config --global user.email $email
    & git config --global user.name  $name
}

# Clear any stale lock left by an interrupted git run.
Get-ChildItem -Path ".git" -Filter "*.lock" -Recurse -ErrorAction SilentlyContinue |
    ForEach-Object { Remove-Item $_.FullName -Force -ErrorAction SilentlyContinue }

if (-not (Test-Path ".git")) {
    Write-Host "Setting up the repository..." -ForegroundColor Cyan
    & git init -q
}

# Make sure the branch is main and the remote points at GitHub.
& git branch -M main 2>$null
if (& git remote 2>$null | Select-String -Quiet '^origin$') {
    & git remote set-url origin $remote
} else {
    & git remote add origin $remote
}

Write-Host "Staging files..." -ForegroundColor Cyan
& git add -A
& git status --short

Write-Host ""
Write-Host "Committing..." -ForegroundColor Cyan
& git commit -m "Garmin MCP connector for runners" 2>&1 | Out-Host

Write-Host ""
Write-Host "Pushing to GitHub. A browser may open to sign in." -ForegroundColor Cyan
& git push -u origin main 2>&1 | Out-Host
if ($LASTEXITCODE -ne 0) { Fail "Push failed. The output above says why." }

Write-Host ""
Write-Host "Published: https://github.com/Tawanda98/garmin-mcp" -ForegroundColor Green
Write-Host ""
