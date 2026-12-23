$ErrorActionPreference = 'Stop'
$src = Split-Path -Parent $MyInvocation.MyCommand.Path
$stage = Join-Path $env:TEMP 'wechat-analysis-npm-stage'
$gitUrl = 'https://github.com/no-drool-cat/dsh-wechat-analysis.git'

Write-Host "[1/5] prepare staging directory: $stage"
if (Test-Path $stage) { Remove-Item -Recurse -Force $stage }
New-Item -ItemType Directory -Path $stage | Out-Null
$items = Get-ChildItem -Force $src | Where-Object { $_.Name -ne '.git' -and $_.Name -notlike 'publish-*.ps1' }
foreach ($i in $items) {
  Copy-Item -Force -Recurse -LiteralPath $i.FullName -Destination (Join-Path $stage $i.Name)
}

Write-Host '[2/5] adjust package metadata for npm'
$pkgPath = Join-Path $stage 'package.json'
$pkg = Get-Content -Raw -Encoding UTF8 $pkgPath | ConvertFrom-Json
$pkg.name = 'dsh-wechat-analysis'
$pkg.description = 'DeepSeek Harness plugin that turns WeChat group chats into visual, evidence-grounded and actionable Chinese insight reports, with 10 role-based templates and purpose-specific recommendations. Contact: hello@haozilinag.com; QQ group: 248780384.'
$pkg.PSObject.Properties.Remove('private')
$pkg.repository = [ordered]@{ type = 'git'; url = $gitUrl }
$pkg.homepage = 'https://github.com/no-drool-cat/dsh-wechat-analysis#readme'
$pkg.bugs = [ordered]@{ url = 'https://github.com/no-drool-cat/dsh-wechat-analysis/issues' }
$pkg.author = 'no-drool-cat'
$pkg.license = 'MIT'
$pkg.keywords = @('deepseek-harness','dsh-plugin','wechat','group-chat','chat-analysis','report','recommendations')
[System.IO.File]::WriteAllText($pkgPath, ($pkg | ConvertTo-Json -Depth 20), (New-Object System.Text.UTF8Encoding($false)))

$patchPath = Join-Path $stage 'cordis.patch.yml'
$patch = Get-Content -Raw -Encoding UTF8 $patchPath
$patch = $patch -replace "'@local/wechat-analysis'", "'dsh-wechat-analysis'"
[System.IO.File]::WriteAllText($patchPath, $patch, (New-Object System.Text.UTF8Encoding($false)))

Write-Host '[3/5] npm pack dry-run'
Push-Location $stage
try { npm pack --dry-run --json | Out-String | Write-Host }
finally { Pop-Location }

Write-Host '[4/5] publish to npm (token from clipboard)'
$token = if ($env:NPM_TOKEN) { $env:NPM_TOKEN.Trim() } else { (Get-Clipboard -Raw).Trim() }
if (-not $token) { throw 'No token in clipboard' }
$npmrc = Join-Path $stage '.npmrc'
"//registry.npmjs.org/:_authToken=$token" | Set-Content -Encoding ASCII -NoNewline $npmrc
Push-Location $stage
try {
  npm publish --access public 2>&1 | Out-String | Write-Host
  if ($LASTEXITCODE -ne 0) { throw "npm publish failed with exit code $LASTEXITCODE" }
}
finally {
  Remove-Item -Force $npmrc -ErrorAction SilentlyContinue
  Pop-Location
}

Write-Host '[5/5] verify npm registry'
Start-Sleep -Seconds 3
$v = Invoke-RestMethod -Uri 'https://registry.npmjs.org/dsh-wechat-analysis/latest' -TimeoutSec 30
"name=$($v.name) version=$($v.version) tarball=$($v.dist.tarball) repository=$($v.repository.url)" | Write-Host
