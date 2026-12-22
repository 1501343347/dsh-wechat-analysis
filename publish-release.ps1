$ErrorActionPreference = 'Stop'
$src = $args[0]
$stage = Join-Path $env:TEMP 'wechat-analysis-npm-stage'
$repo = 'no-drool-cat/dsh-wechat-analysis'
$gitUrl = "https://github.com/$repo.git"
$tokenFile = Join-Path $env:TEMP 'dsh-publish-gh.token'
$tok = if ($env:GH_TOKEN) { $env:GH_TOKEN.Trim() } elseif ($env:GITHUB_TOKEN) { $env:GITHUB_TOKEN.Trim() } elseif (Test-Path -LiteralPath $tokenFile) { (Get-Content -Raw -Encoding ASCII $tokenFile).Trim() } else { throw 'Missing GitHub token: set GH_TOKEN or place a token in the documented temp token file.' }
$h = @{ Authorization = "Bearer $tok"; Accept = 'application/vnd.github+json'; 'X-GitHub-Api-Version' = '2022-11-28' }

Write-Host '[1/6] prepare staging directory'
if (Test-Path $stage) { Remove-Item -Recurse -Force $stage }
New-Item -ItemType Directory -Path $stage | Out-Null
Get-ChildItem -Force $src | Where-Object { $_.Name -ne '.git' -and $_.Name -notlike 'publish-*.ps1' } | ForEach-Object {
  Copy-Item -Force -Recurse -LiteralPath $_.FullName -Destination (Join-Path $stage $_.Name)
}
$pycache = Join-Path $stage 'engine\__pycache__'
if (Test-Path $pycache) { Remove-Item -Recurse -Force $pycache }

Write-Host '[2/6] adjust package metadata for distribution'
$pkgPath = Join-Path $stage 'package.json'
$orig = Get-Content -Raw -Encoding UTF8 $pkgPath | ConvertFrom-Json
$version = $orig.version
$tag = "v$version"
$pkg = [ordered]@{
  name = 'dsh-wechat-analysis'
  version = $version
  description = 'DeepSeek Harness plugin that turns WeChat group chats into visual, evidence-grounded and actionable Chinese insight reports, with 10 role-based templates and purpose-specific recommendations.'
  type = 'module'
  exports = $orig.exports
  files = $orig.files
  dsh = $orig.dsh
  repository = [ordered]@{ type = 'git'; url = $gitUrl }
  homepage = "https://github.com/$repo#readme"
  bugs = [ordered]@{ url = "https://github.com/$repo/issues" }
  author = 'no-drool-cat'
  license = 'MIT'
  keywords = @('deepseek-harness','dsh-plugin','wechat','group-chat','chat-analysis','report','recommendations')
}
$pkgJson = $pkg | ConvertTo-Json -Depth 20
[System.IO.File]::WriteAllText($pkgPath, $pkgJson, (New-Object System.Text.UTF8Encoding($false)))

$patchPath = Join-Path $stage 'cordis.patch.yml'
$patch = (Get-Content -Raw -Encoding UTF8 $patchPath) -replace "'@local/wechat-analysis'", "'dsh-wechat-analysis'"
[System.IO.File]::WriteAllText($patchPath, $patch, (New-Object System.Text.UTF8Encoding($false)))

Write-Host '[3/6] npm pack'
Push-Location $stage
try {
  $packOut = npm pack --pack-destination $stage --json 2>&1 | Out-String
  Write-Host $packOut
  if ($LASTEXITCODE -ne 0) { throw "npm pack failed: $packOut" }
}
finally { Pop-Location }
$tgz = Get-ChildItem -Path $stage -Filter '*.tgz' | Select-Object -First 1
if (-not $tgz) { throw 'no tarball produced by npm pack' }
Write-Host "tarball=$($tgz.FullName) size=$($tgz.Length)"

Write-Host '[4/6] create GitHub release'
$releaseBody = @(
  '## WeChat Group Digest',
  '',
  'Turn WeChat group chats into visual, evidence-grounded and actionable Chinese insight reports — not just summaries.',
  '',
  '- **Zero-setup dependency bootstrap (v1.1)**: first launch checks Node/npm, weflow-cli, Python rendering libraries, browser and WeChat configuration; fixable gaps are filled in order, with live status and honest manual steps when OS permission or login is required.',
  '- **10 role-based templates** for group owners, moderators, opinion leaders, event planners, creators, brands, new members and more.',
  '- A one-sentence verdict, activity charts, discussion threads with quoted evidence, annotated quotes and evidence-based member profiles.',
  '- **Purpose-specific recommendations**: what to address, the evidence behind it, concrete steps and how to tell whether it worked.',
  '- Generate reusable templates from an existing report, image or web page; export a self-contained HTML report and long PNG.',
  '- Group nicknames only. The original chat database is read-only and outputs stay in your chosen local workspace.',
  '',
  'See the [README](https://github.com/no-drool-cat/dsh-wechat-analysis#readme) for real interface screenshots and a tour of the report.',
  '',
  'Install:',
  '',
  '```sh',
  "dsh plugin add https://github.com/no-drool-cat/dsh-wechat-analysis/releases/download/$tag/dsh-wechat-analysis-$version.tgz",
  '```',
  '',
  'Or install from source: `dsh plugin add https://github.com/no-drool-cat/dsh-wechat-analysis.git`',
  '',
  'MIT license.'
) -join "`n"
$release = @{
  tag_name = $tag
  name = "$tag - WeChat Group Digest"
  body = $releaseBody
  draft = $false
  prerelease = $false
  generate_release_notes = $false
} | ConvertTo-Json -Depth 10
try {
  $rel = Invoke-RestMethod -Uri "https://api.github.com/repos/$repo/releases" -Method Post -Headers $h -Body $release -TimeoutSec 60
}
catch {
  $err = $_.ErrorDetails.Message
  if ($err -match 'already_exists') {
  $rel = Invoke-RestMethod -Uri "https://api.github.com/repos/$repo/releases/tags/$tag" -Headers $h -TimeoutSec 60
  } else { throw }
}
$relId = $rel.id
Write-Host "release id=$relId upload_url=$($rel.upload_url)"

Write-Host '[5/6] upload tarball asset'
$assetName = $tgz.Name
$uploadUrl = "https://uploads.github.com/repos/$repo/releases/$relId/assets?name=$assetName"
$uh = @{ Authorization = "Bearer $tok"; Accept = 'application/vnd.github+json'; 'Content-Type' = 'application/gzip' }
try {
  $asset = Invoke-RestMethod -Uri $uploadUrl -Method Post -Headers $uh -InFile $tgz.FullName -TimeoutSec 120
  Write-Host "asset=$($asset.name) url=$($asset.browser_download_url)"
}
catch {
  $err = $_.ErrorDetails.Message
  if ($err -match 'already_exists') {
    $assets = Invoke-RestMethod -Uri "https://api.github.com/repos/$repo/releases/$relId/assets" -Headers $h -TimeoutSec 60
    $existing = $assets | Where-Object { $_.name -eq $assetName }
    if ($existing) {
      Invoke-RestMethod -Uri "https://api.github.com/repos/$repo/releases/assets/$($existing.id)" -Method Delete -Headers $h -TimeoutSec 60 | Out-Null
      $asset = Invoke-RestMethod -Uri $uploadUrl -Method Post -Headers $uh -InFile $tgz.FullName -TimeoutSec 120
      Write-Host "asset re-uploaded=$($asset.browser_download_url)"
    } else { throw }
  } else { throw }
}

Write-Host '[6/6] verify download URL'
$verifyUrl = "https://github.com/$repo/releases/download/$tag/$assetName"
$resp = Invoke-WebRequest -Uri $verifyUrl -Method Head -MaximumRedirection 5 -UseBasicParsing -TimeoutSec 60
Write-Host "verify status=$($resp.StatusCode) content-length=$($resp.Headers['Content-Length'])"
