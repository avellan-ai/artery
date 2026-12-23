#!/bin/sh
# Compile-fail tests: each fixture here must be refused by `blood check`, with the text its
# `/// expect:` first line names. Stages a throwaway copy of the artery package plus one fixture,
# so the checkout is never touched. Fixtures run in parallel (JOBS, default nproc); results
# print in fixture order. Usage: sh tests/refusals/check.sh [fixture.blood ...]
set -u
here=$(cd -- "$(dirname -- "$0")" && pwd -P)
fw=$(cd -- "$here/../../artery" && pwd -P)
blood=${BLOOD:-blood}

# One fixture: `check.sh --one FIXTURE OUTFILE` writes its result lines to OUTFILE, the first
# starting with "ok" or "FAIL".
if [ "${1:-}" = "--one" ]; then
    fx=$2
    res=$3
    name=$(basename -- "$fx" .blood)
    want=$(sed -n '1s#^/// expect: ##p' "$fx")
    if [ -z "$want" ]; then echo "FAIL $name: no '/// expect:' first line" > "$res"; exit 0; fi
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
        echo "FAIL $name: accepted" > "$res"
    elif printf '%s' "$out" | grep -qF -- "$want"; then
        echo "ok   $name" > "$res"
    else
        { echo "FAIL $name: refused for another reason:"; printf '%s\n' "$out" | sed 's/^/     /' | head -8; } > "$res"
    fi
    exit 0
fi

[ $# -gt 0 ] || set -- "$here"/*.blood
jobs=${JOBS:-$(nproc 2>/dev/null || echo 4)}
results=$(mktemp -d "${TMPDIR:-/tmp}/artery-refusals.XXXXXX")
trap 'rm -rf "$results"' EXIT INT TERM
i=0
for fx in "$@"; do
    i=$((i + 1))
    printf '%s\n%s\n' "$fx" "$results/$i"
done | xargs -d '\n' -n 2 -P "$jobs" sh "$here/check.sh" --one
pass=0
fail=0
i=0
for fx in "$@"; do
    i=$((i + 1))
    if [ -f "$results/$i" ]; then
        cat "$results/$i"
        case $(head -n 1 "$results/$i") in
            ok*) pass=$((pass + 1)) ;;
            *) fail=$((fail + 1)) ;;
        esac
    else
        echo "FAIL $(basename -- "$fx" .blood): no result (the check itself failed)"
        fail=$((fail + 1))
    fi
done
echo "refusals: $pass ok, $fail failed"
[ "$fail" -eq 0 ]
