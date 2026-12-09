<#
    setup.ps1 - Deploy the Garmin MCP Worker and wire up its secrets.
    Safe to re-run; it skips steps that are already done.
#>

# Native tools like npm write warnings to stderr. PowerShell can treat that
# as a fatal error, so we check exit codes ourselves instead.
$ErrorActionPreference = 'Continue'
$ProgressPreference    = 'SilentlyContinue'
Set-Location $PSScriptRoot

function Step($n, $text) { Write-Host "`n[$n] $text" -ForegroundColor Cyan }
function Fail($text) {
    Write-Host ""
    Write-Host "FAILED: $text" -ForegroundColor Red
    Write-Host ""
    exit 1
}

# ---------- 0. Node ----------
Step 0 "Checking Node"
$nodeVersion = (& node --version 2>$null | Out-String).Trim()
if (-not $nodeVersion) { Fail "Node isn't installed or isn't on PATH. Get it from https://nodejs.org" }
$major = [int]($nodeVersion -replace '^v(\d+).*', '$1')
if ($major -lt 18) { Fail "Node $nodeVersion is too old. Need 18 or newer." }
Write-Host "  Node $nodeVersion - fine."

# ---------- 1. Install wrangler locally ----------
Step 1 "Installing wrangler"
if (-not (Test-Path "node_modules\wrangler")) {
    Write-Host "  First run, this takes a minute..."
    & npm install --silent --no-fund --no-audit 2>&1 | Out-Null
    if (-not (Test-Path "node_modules\wrangler")) { Fail "npm install didn't produce wrangler. Run 'npm install' manually to see why." }
}
$wrangler = ".\node_modules\.bin\wrangler.cmd"
Write-Host "  Ready."

# ---------- 2. Cloudflare login ----------
Step 2 "Cloudflare account"
$who = (& $wrangler whoami 2>&1 | Out-String)
if ($who -match 'not authenticated|not logged in|You are not') {
    Write-Host "  Opening a browser to authorise Cloudflare. Approve it, then come back here."
    & $wrangler login
    if ($LASTEXITCODE -ne 0) { Fail "Cloudflare login didn't complete." }
} else {
    Write-Host "  Already logged in."
}

# ---------- 3. Deploy ----------
Step 3 "Deploying the Worker"
$deployOutput = (& $wrangler deploy 2>&1 | Out-String)
Write-Host $deployOutput
if ($LASTEXITCODE -ne 0) {
    if ($deployOutput -match 'workers\.dev subdomain') {
        Write-Host ""
        Write-Host "You need a workers.dev subdomain before anything can be published." -ForegroundColor Yellow
        Write-Host "It's a one-time step on your Cloudflare account:" -ForegroundColor Yellow
        Write-Host ""
        Write-Host "  1. Open the dash.cloudflare.com onboarding link printed above"
        Write-Host "  2. Choose any subdomain name - it becomes the middle of your URL"
        Write-Host "  3. Save, then run this setup again"
        Write-Host ""
        Fail "No workers.dev subdomain registered yet."
    }
    Fail "Deploy failed. The output above says why."
}

$workerUrl = ([regex]::Match($deployOutput, 'https://[A-Za-z0-9._-]+\.workers\.dev')).Value
if (-not $workerUrl) {
    Write-Host "  Couldn't spot the URL automatically." -ForegroundColor Yellow
    $workerUrl = (Read-Host "  Paste your Worker URL from the output above").Trim()
}
if (-not $workerUrl) { Fail "No Worker URL." }
Write-Host "  Worker URL: $workerUrl" -ForegroundColor Green

# ---------- 4. Garmin key ----------
Step 4 "Garmin Personal API key"
$existingKey = "$HOME\.config\garmin\connect-personal-api-key"
$garminKey = $null

if (Test-Path $existingKey) {
    $reuse = Read-Host "  Found the key saved on this machine. Use it? (Y/n)"
    if ($reuse -eq '' -or $reuse -match '^[Yy]') {
        $garminKey = (Get-Content $existingKey -Raw).Trim()
    }
}
if (-not $garminKey) {
    $secure = Read-Host "  Paste your Garmin Personal API key" -AsSecureString
    $garminKey = [Runtime.InteropServices.Marshal]::PtrToStringBSTR(
        [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
    ).Trim()
}
if (-not $garminKey) { Fail "No Garmin key supplied." }

Write-Host "  Uploading to Cloudflare..."
$garminKey | & $wrangler secret put GARMIN_API_KEY 2>&1 | Out-Null
if ($LASTEXITCODE -ne 0) { Fail "Couldn't store GARMIN_API_KEY." }
Write-Host "  Stored."

# ---------- 5. Access token ----------
Step 5 "Access token for the connector"
$detailsPath = Join-Path $PSScriptRoot 'connector-details.txt'
$mcpToken = $null

if (Test-Path $detailsPath) {
    $previous = (Select-String -Path $detailsPath -Pattern '^\s*Token:\s*(\S+)').Matches.Groups[1].Value
    Write-Host "  A token already exists for this connector."
    $rotate = Read-Host "  Generate a NEW one? This breaks the existing connector until you update it in Claude. (y/N)"
    if ($rotate -notmatch '^[Yy]') {
        $mcpToken = $previous
        Write-Host "  Keeping the current token."
    }
}

if (-not $mcpToken) {
    $chars    = (48..57) + (65..90) + (97..122)
    $mcpToken = -join ($chars | Get-Random -Count 48 | ForEach-Object { [char]$_ })
    $mcpToken | & $wrangler secret put MCP_AUTH_TOKEN 2>&1 | Out-Null
    if ($LASTEXITCODE -ne 0) { Fail "Couldn't store MCP_AUTH_TOKEN." }
    Write-Host "  Generated and stored a new 48-character token." -ForegroundColor Green
}

# ---------- 6. Health check ----------
Step 6 "Checking it's alive"
$ok = $false
foreach ($try in 1..4) {
    Start-Sleep -Seconds (3 * $try)
    try {
        if ((Invoke-RestMethod -Uri "$workerUrl/health" -TimeoutSec 20) -eq 'ok') { $ok = $true; break }
    } catch { }
    Write-Host "  not up yet (attempt $try)..."
}
if ($ok) { Write-Host "  Responding." -ForegroundColor Green }
else { Write-Host "  No response yet. Workers can take a minute; try the URL in a browser." -ForegroundColor Yellow }

# ---------- 7. Details ----------
$details = @"
Garmin MCP connector
====================
Created: $(Get-Date -Format 'yyyy-MM-dd HH:mm')

In Claude: Settings -> Connectors -> Add custom connector

  URL:             $workerUrl
  Authentication:  Bearer token
  Token:           $mcpToken

Keep this file private. The token is the only thing stopping anyone
who finds that URL from reading your health data.

To replace the token later:
  .\node_modules\.bin\wrangler.cmd secret put MCP_AUTH_TOKEN
then update the connector in Claude to match.
"@
Set-Content -Path $detailsPath -Value $details -Encoding UTF8

Write-Host ""
Write-Host "=======================================================" -ForegroundColor Green
Write-Host " Done. Add this to Claude:" -ForegroundColor Green
Write-Host "=======================================================" -ForegroundColor Green
Write-Host ""
Write-Host "  Settings -> Connectors -> Add custom connector"
Write-Host ""
Write-Host "  URL:    $workerUrl"
Write-Host "  Auth:   Bearer token"
Write-Host "  Token:  $mcpToken"
Write-Host ""
Write-Host "Also saved to connector-details.txt (keep it private)."
Write-Host ""
