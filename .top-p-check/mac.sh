#!/bin/bash
set -euo pipefail

if [[ $(uname -s) != Darwin ]]; then
    echo 'macOS is required for WKWebView' >&2
    exit 2
fi

here=$(cd "$(dirname "$0")" && pwd -P)
out="$PWD/evidence/mac-ui"
mkdir -p "$out"
test -s "$here/preview.html"
xcrun --sdk macosx clang -fobjc-arc -fblocks -mmacosx-version-min=12.0 \
    -framework AppKit -framework WebKit "$here/TopPRunner.m" -o "$here/TopPRunner"

failed=0
run_case() {
    local name=$1 query=$2 width=$3 height=$4
    printf 'WKWebView %s (%sx%s)\n' "$name" "$width" "$height"
    if ! "$here/TopPRunner" "$here/preview.html" "$out" "$name" "$query" "$width" "$height"; then
        failed=1
    fi
}

run_case detail      'mode=detail&lang=zh-cn'               1280 720
run_case review      'mode=detail&lang=zh-cn&review=1'        900 600
run_case fingerprint 'mode=fingerprint&lang=zh-cn'            900 600
run_case monitor     'mode=monitor&lang=zh-cn'                900 600
run_case reasoning   'mode=reasoning&lang=zh-cn'              900 600
run_case dark        'mode=detail&lang=de&theme=dark&private=1' 900 600
exit "$failed"
