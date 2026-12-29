#!/usr/bin/env bash
[[ $(uname -s) == Linux ]] || { echo "Run portable Truman work on t3-box." >&2; exit 1; }
export PATH="$HOME/.cargo/bin:$PATH"
if [[ $(node -p 'process.versions.node.split(".")[0]') != 24 ]]; then
    export PATH="$HOME/.cargo/bin:/usr/bin:$PATH"
    [[ $(node -p 'process.versions.node.split(".")[0]') == 24 ]] || {
        echo "Install Node 24 for Truman." >&2; exit 1;
    }
fi
export WRANGLER_SEND_METRICS=false
unset CARGO_TARGET_DIR
