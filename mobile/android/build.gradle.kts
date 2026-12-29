plugins {
    id("com.android.library") version "9.2.1"
}

android {
    namespace = "dev.truman.sdk"
    compileSdk = 36
    defaultConfig {
        minSdk = 24
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
        consumerProguardFiles("consumer-rules.pro")
    }
    testOptions.unitTests.all {
        it.inputs.file(file("../target/release/${System.mapLibraryName("truman_mobile")}"))
        it.systemProperty("jna.library.path", file("../target/release").absolutePath)
    }
}

dependencies {
    compileOnly("androidx.annotation:annotation:1.9.1")
    implementation("net.java.dev.jna:jna:5.19.1@aar")
    testImplementation("net.java.dev.jna:jna:5.19.1@jar")
    testImplementation("junit:junit:4.13.2")
    androidTestImplementation("androidx.test:runner:1.7.0")
    androidTestImplementation("junit:junit:4.13.2")
}

androidComponents {
    onVariants { variant ->
        variant.androidTest?.sources?.kotlin?.addStaticSourceDirectory("src/test/kotlin")
    }
}

// Resolve the JVM classpath and the emulator runner (including UTP) without launching either.
tasks.register("prepareOfflineTests") {
    inputs.files(tasks.named<Test>("testDebugUnitTest").get().classpath)
    inputs.files(tasks.named("connectedDebugAndroidTest").get().inputs.files)
    doLast {
        logger.lifecycle("Prepared ${inputs.files.files.size} Android test inputs")
    }
}
