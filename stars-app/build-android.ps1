# =====================================================================
# 星斗篷减速器 · Android 极轻版一键打包脚本 (arm64-v8a)
# 作用：将 STARS_PAYLOAD_SECRET 仅在编译期安全注入 BuildConfig（不写进源码）
#       自动复用共享 ui/ + 白底小猫图标 + GeoDB + starscore.aar 编出 APK
# =====================================================================
$ErrorActionPreference = 'Stop'

$appRoot    = Split-Path -Parent $MyInvocation.MyCommand.Path
$androidDir = Join-Path $appRoot 'android'
$goCoreDir  = Join-Path $androidDir 'go-core'
$aarPath    = Join-Path $androidDir 'app\libs\starscore.aar'
$outApk     = Join-Path $appRoot 'XingDouPeng-Android-arm64.apk'

# 1. 确保已提供 PAYLOAD_SECRET
if ([string]::IsNullOrWhiteSpace($env:STARS_PAYLOAD_SECRET)) {
    Write-Host "未检测到环境变量 STARS_PAYLOAD_SECRET。" -ForegroundColor Yellow
    $inputSecret = Read-Host "请输入你 Cloudflare Workers 里设置的 PAYLOAD_SECRET 密钥"
    if ([string]::IsNullOrWhiteSpace($inputSecret)) {
        Write-Host "已取消：正式版 APK 必须提供 PAYLOAD_SECRET，朋友端才不需要手填密钥。" -ForegroundColor Red
        exit 1
    }
    $env:STARS_PAYLOAD_SECRET = $inputSecret.Trim()
}

# 1.5 优先锁定 JDK 21 防止 JDK 24 与 gomobile javac / Gradle 8.7 冲突
if (Test-Path 'D:\java\jdk-21.0.4-full') {
    $env:JAVA_HOME = 'D:\java\jdk-21.0.4-full'
    $env:PATH = "$env:JAVA_HOME\bin;" + $env:PATH
}

# 2. 若 starscore.aar 不存在或 starscore.go 比 aar 更新，自动调用 gomobile 编译
$goSrcPath = Join-Path $goCoreDir 'starscore.go'
$needRebuildAar = (-not (Test-Path $aarPath)) -or ((Get-Item $goSrcPath).LastWriteTimeUtc -gt (Get-Item $aarPath).LastWriteTimeUtc)
if ($needRebuildAar) {
    Write-Host "`n[1/2] 正在编译 Go-Mihomo 内核库 starscore.aar (arm64)..." -ForegroundColor Cyan
    $env:PATH = "$env:USERPROFILE\go\bin;" + $env:PATH
    $env:ANDROID_HOME = 'E:\Android\Sdk'
    $ndkDir = Get-ChildItem 'E:\Android\Sdk\ndk' -Directory | Sort-Object Name -Descending | Select-Object -First 1
    if (-not $ndkDir) { throw "未在 E:\Android\Sdk\ndk 找到 NDK" }
    $env:ANDROID_NDK_HOME = $ndkDir.FullName
    $env:GOPROXY = 'https://goproxy.cn,direct'

    Push-Location $goCoreDir
    try {
        gomobile bind -target=android/arm64 -androidapi=24 -ldflags="-s -w" -tags="with_gvisor,cmfa" -o $aarPath .
        if ($LASTEXITCODE -ne 0) { throw "gomobile bind 失败" }
    } finally {
        Pop-Location
    }
} else {
    Write-Host "`n[1/2] 已检测到现成内核库 starscore.aar，直接复用！" -ForegroundColor Green
}

# 3. 定位本地已缓存的 gradle.bat，并优先锁定 JDK 21 防止 JDK 24 与 Gradle 8.7 冲突
if (Test-Path 'D:\java\jdk-21.0.4-full') {
    $env:JAVA_HOME = 'D:\java\jdk-21.0.4-full'
    $env:PATH = "$env:JAVA_HOME\bin;" + $env:PATH
}
$gradleBat = Get-ChildItem "$env:USERPROFILE\.gradle\wrapper\dists\gradle-8.7-bin" -Recurse -Filter 'gradle.bat' -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty FullName
if (-not $gradleBat) {
    $gradleBat = Get-ChildItem "$env:USERPROFILE\.gradle\wrapper\dists" -Recurse -Filter 'gradle.bat' -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty FullName
}
if (-not $gradleBat) { throw "找不到本地 gradle.bat" }

Write-Host "`n[2/2] 正在使用 Gradle 编译星斗篷 Android APK..." -ForegroundColor Cyan
Push-Location $androidDir
try {
    & $gradleBat assembleRelease
    if ($LASTEXITCODE -ne 0) { throw "Gradle assembleRelease 失败" }
} finally {
    Pop-Location
}

$builtApk = Join-Path $androidDir 'app\build\outputs\apk\release\app-release.apk'
Copy-Item -Force $builtApk $outApk

Write-Host "`n✅ Android 正式版 APK 打包完成！" -ForegroundColor Green
Get-Item $outApk | Select-Object Name, @{N='SizeMB';E={[math]::Round($_.Length/1MB,2)}}, FullName | Format-Table -AutoSize
Write-Host "把手机连电脑后可直接安装：adb install -r `"$outApk`"" -ForegroundColor Cyan
