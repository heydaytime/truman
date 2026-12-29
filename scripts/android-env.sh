#!/usr/bin/env bash
export ANDROID_HOME="${ANDROID_HOME:-$HOME/Android/Sdk}"
export ANDROID_NDK_HOME="$ANDROID_HOME/ndk/28.2.13676358"
export PATH="$HOME/.local/bin:$ANDROID_HOME/platform-tools:$PATH"
export JAVA_HOME="$(dirname "$(dirname "$(readlink -f "$(command -v java)")")")"
export GRADLE="$HOME/.local/share/truman/gradle-9.4.1/bin/gradle"
[[ -x $GRADLE && -f $ANDROID_HOME/platforms/android-36/android.jar && -d $ANDROID_NDK_HOME ]] || {
    echo "Run scripts/setup.sh android on Linux to install Gradle 9.4.1 and Android SDK components." >&2; exit 1;
}
grep -q '^JAVA_VERSION="21[."]' "$JAVA_HOME/release" || { echo "Select JDK 21 on PATH." >&2; exit 1; }
