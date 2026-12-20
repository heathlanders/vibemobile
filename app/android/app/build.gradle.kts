import java.io.FileInputStream
import java.util.Properties

plugins {
    id("com.android.application")
    id("kotlin-android")
    id("com.google.gms.google-services")
    // The Flutter Gradle Plugin must be applied after the Android and Kotlin Gradle plugins.
    id("dev.flutter.flutter-gradle-plugin")
}

// Release signing creds live in android/key.properties (gitignored), pointing at a
// keystore kept outside the repo. Absent on machines that only build debug.
val keystorePropertiesFile = rootProject.file("key.properties")
val keystoreProperties = Properties()
if (keystorePropertiesFile.exists()) {
    FileInputStream(keystorePropertiesFile).use { keystoreProperties.load(it) }
}

// Lab build (proposal 84): `flutter build apk --flavor lab`. The flavor exists only when a
// Lab task is requested, so the default/release build keeps no flavors and stays unchanged.
val labBuild = gradle.startParameter.taskNames.any { it.contains("Lab") }

android {
    namespace = "com.vibemobile.vibemobile"
    compileSdk = flutter.compileSdkVersion
    ndkVersion = flutter.ndkVersion

    compileOptions {
        // flutter_local_notifications needs java.time on older Android (ADR 0013).
        isCoreLibraryDesugaringEnabled = true
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = JavaVersion.VERSION_17.toString()
    }

    defaultConfig {
        // TODO: Specify your own unique Application ID (https://developer.android.com/studio/build/application-id.html).
        applicationId = "com.vibemobile.vibemobile"
        // You can update the following values to match your application needs.
        // For more information, see: https://flutter.dev/to/review-gradle-config.
        minSdk = flutter.minSdkVersion
        targetSdk = flutter.targetSdkVersion
        versionCode = flutter.versionCode
        versionName = flutter.versionName
    }

    signingConfigs {
        if (keystorePropertiesFile.exists()) {
            create("release") {
                storeFile = file(keystoreProperties["storeFile"] as String)
                storePassword = keystoreProperties["storePassword"] as String
                keyAlias = keystoreProperties["keyAlias"] as String
                keyPassword = keystoreProperties["keyPassword"] as String
            }
        }
    }

    buildTypes {
        release {
            // Real release key when key.properties is present; debug key otherwise so
            // `flutter run --release` still works without the keystore.
            signingConfig = if (keystorePropertiesFile.exists()) {
                signingConfigs.getByName("release")
            } else {
                signingConfigs.getByName("debug")
            }
        }
    }

    if (labBuild) {
        flavorDimensions += "track"
        productFlavors {
            create("lab") {
                dimension = "track"
                // Installs beside the real app; name comes from src/lab/AndroidManifest.xml.
                applicationIdSuffix = ".lab"
                signingConfig = signingConfigs.getByName("debug")
            }
        }
    }
}

// No Firebase app is registered for the .lab id, so the lab skips google-services
// (push init fails soft; see docs/style-lab/LAB.md).
tasks.configureEach {
    if (labBuild && name.contains("GoogleServices") && name.contains("Lab")) enabled = false
}

flutter {
    source = "../.."
}

dependencies {
    coreLibraryDesugaring("com.android.tools:desugar_jdk_libs:2.1.4")
}
