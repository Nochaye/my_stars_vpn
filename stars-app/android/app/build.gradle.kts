plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

// 从环境变量安全注入共享解密密钥（绝不硬编码进源码）
val starsPayloadSecret: String = System.getenv("STARS_PAYLOAD_SECRET")?.trim() ?: ""

android {
    namespace = "xyz.stars362777.xingdoupeng"
    compileSdk = 35

    defaultConfig {
        applicationId = "xyz.stars362777.xingdoupeng"
        minSdk = 24
        targetSdk = 35
        versionCode = 1
        versionName = "1.0.0"

        ndk {
            abiFilters += listOf("arm64-v8a")
        }

        val escaped = starsPayloadSecret.replace("\\", "\\\\").replace("\"", "\\\"")
        buildConfigField("String", "STARS_PAYLOAD_SECRET", "\"$escaped\"")
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            // 无自建 keystore 时沿用 debug 签名，确保可直接安装到安卓手机
            signingConfig = signingConfigs.getByName("debug")
        }
    }

    buildFeatures {
        buildConfig = true
    }

    // 启用传统原生库压缩打包，把约 30MB 的 libgojni.so 压缩进 APK，体积直接砍半！
    packaging {
        jniLibs {
            useLegacyPackaging = true
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions {
        jvmTarget = "17"
    }

    sourceSets {
        getByName("main") {
            // 直接把共享前端 ../../ui 与生成目录纳入 assets，无需手工复制
            assets.srcDirs("src/main/assets", layout.buildDirectory.dir("generated/starsAssets"))
        }
    }
}

// 打包前自动同步共享卡通 ui/ 和预置 Geo 数据库到 APK assets
val syncStarsAssets by tasks.registering(Copy::class) {
    val outDir = layout.buildDirectory.dir("generated/starsAssets")
    into(outDir)
    from(rootProject.file("../ui")) {
        into("ui")
    }
    val geoSrc1 = rootProject.file("../dist/geo")
    val geoSrc2 = rootProject.file("../../stars-cli/runtime")
    val geoDir = if (geoSrc1.exists()) geoSrc1 else geoSrc2
    from(geoDir) {
        include("GeoSite.dat", "geoip.metadb")
        into("geo")
    }
}

tasks.named("preBuild") {
    dependsOn(syncStarsAssets)
}

dependencies {
    implementation(fileTree(mapOf("dir" to "libs", "include" to listOf("*.aar", "*.jar"))))
    implementation("androidx.core:core-ktx:1.15.0")
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.9.0")
    implementation("org.yaml:snakeyaml:2.2")
}
