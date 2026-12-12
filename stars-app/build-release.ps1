# =====================================================================
# 星斗篷减速器 · 一键正式版打包脚本 (Release)
# 作用：将 STARS_PAYLOAD_SECRET 仅在编译期安全注入 exe（不写进源码）
#       编出极致精简版 exe (~6MB)，并打包含 mihomo + GeoDB 的便携版 zip
# =====================================================================
$ErrorActionPreference = 'Stop'

$appRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$wsRoot  = Split-Path -Parent $appRoot
$tauriDir = Join-Path $appRoot 'src-tauri'
$distDir  = Join-Path $appRoot 'dist'
$zipPath  = Join-Path $appRoot 'XingDouPeng-Windows-x64.zip'

# 1. 确保已提供 PAYLOAD_SECRET（优先读环境变量，没设就在终端交互输入，绝不落盘）
if ([string]::IsNullOrWhiteSpace($env:STARS_PAYLOAD_SECRET)) {
    Write-Host "未检测到环境变量 STARS_PAYLOAD_SECRET。" -ForegroundColor Yellow
    $inputSecret = Read-Host "请输入你 Cloudflare Workers 里设置的 PAYLOAD_SECRET 密钥"
    if ([string]::IsNullOrWhiteSpace($inputSecret)) {
        Write-Host "已取消：正式版必须提供 PAYLOAD_SECRET，朋友端才不需要手填密钥。" -ForegroundColor Red
        exit 1
    }
    $env:STARS_PAYLOAD_SECRET = $inputSecret.Trim()
}

# 2. 检查旧进程，防止覆盖 dist/星斗篷减速器.exe 时报“拒绝访问”
Get-Process -Name '星斗篷减速器','xingdoupeng' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue

Write-Host "`n[1/3] 正在编译正式发布版 (Release，首次优化编译约 1~2 分钟)..." -ForegroundColor Cyan
$cargoCfg = "$env:TEMP\stars_rsproxy.toml"
@"
[source.crates-io]
replace-with = 'rsproxy-sparse'

[source.rsproxy-sparse]
registry = "sparse+https://rsproxy.cn/index/"
"@ | Set-Content -Encoding UTF8 $cargoCfg

Push-Location $tauriDir
try {
    cargo build --release --offline --config $cargoCfg
    if ($LASTEXITCODE -ne 0) {
        Write-Host "离线缓存不足，尝试联网走 rsproxy 镜像编译..." -ForegroundColor Yellow
        cargo build --release --config $cargoCfg
        if ($LASTEXITCODE -ne 0) { throw "Cargo Release 编译失败" }
    }
} finally {
    Pop-Location
}

Write-Host "`n[2/3] 正在组装便携运行目录 dist/ ..." -ForegroundColor Cyan
New-Item -ItemType Directory -Force -Path "$distDir\bin","$distDir\geo" | Out-Null
Copy-Item -Force "$tauriDir\target\release\xingdoupeng.exe" "$distDir\星斗篷减速器.exe"
Copy-Item -Force "$wsRoot\stars-cli\bin\mihomo.exe" "$distDir\bin\mihomo.exe"
Copy-Item -Force "$wsRoot\stars-cli\runtime\GeoSite.dat" "$distDir\geo\GeoSite.dat"
Copy-Item -Force "$wsRoot\stars-cli\runtime\geoip.metadb" "$distDir\geo\geoip.metadb"

Write-Host "`n[3/3] 正在压缩可直接分享给朋友的 ZIP 包..." -ForegroundColor Cyan
if (Test-Path $zipPath) { Remove-Item -Force $zipPath }
Compress-Archive -Path "$distDir\*" -DestinationPath $zipPath -Force

Write-Host "`n✅ 正式版打包完成！" -ForegroundColor Green
Get-Item "$distDir\星斗篷减速器.exe", $zipPath | Select-Object Name, @{N='SizeMB';E={[math]::Round($_.Length/1MB,2)}}, FullName | Format-Table -AutoSize
Write-Host "现在你可以直接双击运行：$distDir\星斗篷减速器.exe" -ForegroundColor Cyan
Write-Host "或者把压缩包发给朋友：$zipPath" -ForegroundColor Cyan
