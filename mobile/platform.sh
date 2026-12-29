# Sourced from mobile/ by both the build and device test entry points.
export PATH="$HOME/.cargo/bin:$PATH"
unset CARGO_TARGET_DIR
case "$1" in
    apple) required_os=Darwin ;;
    swift|android|prepare) required_os=Linux ;;
    *) echo "Unknown mobile target: $1" >&2; exit 2 ;;
esac
if [[ $(uname -s) != "$required_os" ]]; then
    echo "The $1 target requires $required_os" >&2
    exit 1
fi

if [[ $1 == apple ]]; then
    (cd .. && scripts/handoff.py verify mobile)
    export MACOSX_DEPLOYMENT_TARGET=13.0 IPHONEOS_DEPLOYMENT_TARGET=15.0
else
    if [[ $1 == android ]]; then export CARGO_NET_OFFLINE=true; fi
    ../truman verify
fi

if [[ $1 == android || $1 == prepare ]]; then
    source ../scripts/android-env.sh
    export ANDROID_USER_HOME="$PWD/target/android-user"
    mkdir -p "$ANDROID_USER_HOME"
    echo '{"hasOptedIn":false,"debugDisablePublishing":true}' > "$ANDROID_USER_HOME/analytics.settings"

    run_gradle() {
        "$GRADLE" -p android --no-scan --no-daemon -Pandroid.builder.sdkDownload=false "$@"
    }
fi
