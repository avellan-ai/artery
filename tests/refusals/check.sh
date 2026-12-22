#!/bin/sh
# Compile-fail tests: each fixture here must be refused by `blood check`, with the text its
# `/// expect:` first line names. Stages a throwaway copy of the artery package plus one fixture,
# so the checkout is never touched. Usage: sh tests/refusals/check.sh [fixture.blood ...]
set -u
here=$(cd -- "$(dirname -- "$0")" && pwd -P)
fw=$(cd -- "$here/../../artery" && pwd -P)
blood=${BLOOD:-blood}
[ $# -gt 0 ] || set -- "$here"/*.blood
pass=0
fail=0
for fx in "$@"; do
    name=$(basename -- "$fx" .blood)
    want=$(sed -n '1s#^/// expect: ##p' "$fx")
    if [ -z "$want" ]; then echo "FAIL $name: no '/// expect:' first line"; fail=$((fail + 1)); continue; fi
    tmp=$(mktemp -d "${TMPDIR:-/tmp}/artery-refusal.XXXXXX")
    mkdir "$tmp/artery"
    cp "$fw"/*.blood "$tmp/artery/"
    grep -v 'unloaded:' "$fw/package.blood" > "$tmp/artery/package.blood"
    rm -f "$tmp/artery/"*_tests.blood
    cp "$fx" "$tmp/artery/zz_fixture.blood"
    printf 'Workspace { members: ["artery"] }\n' > "$tmp/workspace.blood"
    out=$(cd "$tmp" && "$blood" check 2>&1)
    status=$?
    rm -rf "$tmp"
    if [ "$status" -eq 0 ] && ! printf '%s' "$out" | grep -q 'rejected'; then
        echo "FAIL $name: accepted"; fail=$((fail + 1))
    elif printf '%s' "$out" | grep -qF -- "$want"; then
        echo "ok   $name"; pass=$((pass + 1))
    else
        echo "FAIL $name: refused for another reason:"; printf '%s\n' "$out" | sed 's/^/     /' | head -8
        fail=$((fail + 1))
    fi
done
echo "refusals: $pass ok, $fail failed"
[ "$fail" -eq 0 ]
