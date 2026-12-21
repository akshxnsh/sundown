#!/bin/sh
# Measures whether the Windows bind mount (-v <repo>:/src) is what makes Court's Docker checks slow.
# Usage: sh scripts/bench-bindmount.sh <repo-dir> [go-package, default ./pkg/services/featuremgmt/...]
# Runs `go build` two ways with a warm cache volume and prints wall seconds for each:
#   bind: repo bind-mounted from the host (what Court does today)
#   copy: repo copied into the container filesystem first (copy time included)
# If copy-build is much faster than bind-build, keep a warm repo copy in a Docker volume for Court.
set -eu
repo=${1:?repo dir}
pkg=${2:-./pkg/services/featuremgmt/...}
img=${SUNDOWN_GO_DOCKER:-sundown-go-target:1.27}
vol_cache=sundown-bench-cache
secs() { date +%s; }
run_bind() { docker run --rm -v "$vol_cache:/cache" -e GOCACHE=/cache/go-build -e GOMODCACHE=/cache/go-mod -v "$repo:/src" -w /src "$img" sh -c "go build $pkg"; }
echo "warming cache (first bind build, not timed)"; run_bind >/dev/null 2>&1 || true
t=$(secs); run_bind >/dev/null 2>&1; echo "bind build:  $(( $(secs) - t ))s"
t=$(secs)
docker run --rm -v "$vol_cache:/cache" -e GOCACHE=/cache/go-build -e GOMODCACHE=/cache/go-mod -v "$repo:/host:ro" -w / "$img" sh -c "cp -a /host /work && cd /work && go build $pkg" >/dev/null 2>&1
echo "copy+build (copy time included): $(( $(secs) - t ))s"
echo "Compare: if copy+build is well under bind build, Court should keep a warm in-volume copy."
