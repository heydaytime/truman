plugins {
    id("com.android.library") version "9.2.1"
}

android {
    namespace = "dev.truman.sdk"
    compileSdk = 36
    defaultConfig {
        minSdk = 24
        consumerProguardFiles("consumer-rules.pro")
    }
    testOptions.unitTests.all {
        it.inputs.file(file("../target/release/${System.mapLibraryName("truman_mobile")}"))
        it.systemProperty("jna.library.path", file("../target/release").absolutePath)
    }
}

dependencies {
    implementation("net.java.dev.jna:jna:5.19.1@aar")
    testImplementation("net.java.dev.jna:jna:5.19.1@jar")
    testImplementation("junit:junit:4.13.2")
}
