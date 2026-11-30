import java.time.Instant

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

val rootPackageJson = rootProject.projectDir.parentFile.resolve("package.json")
val resolvedVersionName: String = if (rootPackageJson.exists()) {
    Regex(""""version"\s*:\s*"([^"]+)"""")
        .find(rootPackageJson.readText())
        ?.groupValues
        ?.getOrNull(1)
        ?: "1.0.0"
} else {
    "1.0.0"
}

val resolvedGitCommit: String = (System.getenv("GITHUB_SHA") ?: run {
    try {
        val process = ProcessBuilder("git", "rev-parse", "HEAD")
            .directory(rootProject.projectDir.parentFile)
            .redirectErrorStream(true)
            .start()
        val output = process.inputStream.bufferedReader().readText().trim()
        if (process.waitFor() == 0) output else ""
    } catch (_: Exception) {
        ""
    }
}).lowercase().replace(Regex("[^0-9a-f]"), "").take(40)

val resolvedBuildTime: String = (System.getenv("BUILD_TIMESTAMP") ?: Instant.now().toString())
    .replace("\"", "")
    .trim()

android {
    namespace = "com.karpenator.localsender"
    compileSdk = 34

    defaultConfig {
        applicationId = "com.karpenator.localsender"
        minSdk = 26
        targetSdk = 34
        versionCode = (System.currentTimeMillis() / 10000L).toInt()
        versionName = resolvedVersionName

        buildConfigField("String", "GIT_COMMIT", "\"$resolvedGitCommit\"")
        buildConfigField("String", "BUILD_TIME", "\"$resolvedBuildTime\"")
        buildConfigField("String", "GITHUB_REPO", "\"Karpenator/LocalSender\"")
    }

    buildFeatures {
        buildConfig = true
    }

    signingConfigs {
        val keystorePath = System.getenv("ANDROID_KEYSTORE_PATH")
        val keystoreFile = if (!keystorePath.isNullOrBlank()) file(keystorePath) else file("release.jks")
        if (keystoreFile.exists()) {
            create("release") {
                storeFile = keystoreFile
                storePassword = System.getenv("ANDROID_KEYSTORE_PASSWORD") ?: "localsender123"
                keyAlias = System.getenv("ANDROID_KEY_ALIAS") ?: "localsender"
                keyPassword = System.getenv("ANDROID_KEY_PASSWORD") ?: "localsender123"
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            signingConfig = signingConfigs.findByName("release") ?: signingConfigs.getByName("debug")
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro"
            )
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }

    testOptions {
        unitTests.isReturnDefaultValues = true
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.13.1")
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("androidx.activity:activity-ktx:1.9.1")
    implementation("androidx.documentfile:documentfile:1.0.1")
    implementation("androidx.recyclerview:recyclerview:1.3.2")
    implementation("com.google.android.material:material:1.12.0")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.8.1")
    implementation("com.squareup.okhttp3:okhttp:4.12.0")

    testImplementation("junit:junit:4.13.2")
    testImplementation("org.json:json:20240303")
}
