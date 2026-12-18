#Requires -Version 5.1
<#
.SYNOPSIS
  微信聊天记录分析插件「一键安装 / 零补丁 / 独立窗口」便携性自检。
  从任意新电脑安装后运行本脚本，确认没有遗留机器相关的硬编码路径与系统级补丁依赖。

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File .\verify-portability.ps1
#>
$ErrorActionPreference = 'Stop'
$src = Split-Path -Parent $MyInvocation.MyCommand.Path
$fail = 0
function Check($ok, $msg) {
  if ($ok) { "  [OK]   $msg" } else { "  [FAIL] $msg"; $script:fail++ }
}

"== 微信聊天记录分析插件便携性自检 =="
"插件目录: $src"

"1) 源码语法"
foreach ($f in @('index.js','client.js','dist\app.js')) {
  $p = Join-Path $src $f
  if (-not (Test-Path $p)) { Check $false "$f 缺失"; continue }
  $null = & node --check $p 2>&1
  Check ($LASTEXITCODE -eq 0) "$f node --check"
}

"2) 机器相关硬编码路径扫描"
$bad = Get-ChildItem $src -Recurse -File -Include *.js,*.json,*.yml,*.html,*.css |
  Select-String -Pattern 'C:\\Users\\GC060|session-58e0904e|C:\\DeepSeek works\\聊天记录蒸馏' -ErrorAction SilentlyContinue
Check ($bad.Count -eq 0) "无特定用户/会话/工作区绝对路径（命中 $($bad.Count) 处）"
if ($bad.Count -gt 0) { $bad | ForEach-Object { "         $($_.Path):$($_.LineNumber)" } }

"3) 零补丁依赖扫描"
$patchRef = Get-ChildItem $src -Recurse -File -Include *.js,*.json,*.yml,*.html,*.css |
  Select-String -Pattern 'asar_autopatch|app\.asar|bak-standalone|TitleWatcher|watchdog\.vbs|schtasks|Register-Scheduled' -ErrorAction SilentlyContinue
Check ($patchRef.Count -eq 0) "不依赖 asar 补丁/计划任务（命中 $($patchRef.Count) 处）"

"4) 独立窗口零补丁实现就位"
$idx = Get-Content (Join-Path $src 'index.js') -Raw -Encoding UTF8
Check ($idx -match 'standaloneAuthRule') "短期 token 鉴权规则已注册"
Check ($idx -match '--app=') "以系统浏览器 --app 模式开窗（无需改 DSH 窗口处理器）"
Check ($idx -match "spawn\('msedge'|msedge") "浏览器候选包含 Edge"
$cli = Get-Content (Join-Path $src 'client.js') -Raw -Encoding UTF8
Check ($cli -match '/standalone/launch') "客户端调用了 /api/standalone/launch"

"5) 运行时依赖"
$deps = & where.exe node 2>$null
Check ($LASTEXITCODE -eq 0) "node 在 PATH 上: $($deps -join ', ')"

if ($fail -eq 0) {
  "`n全部通过：插件为纯插件目录（零补丁），可复制本目录后一键安装使用。"
  exit 0
} else {
  "`n有 $fail 项未通过，请按上面提示修复。"
  exit 1
}
