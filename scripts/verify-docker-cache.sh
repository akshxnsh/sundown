#!/bin/sh
# Verifies the Go build cache volumes work: second build must be >=3x faster than the first.
# Usage: scripts/verify-docker-cache.sh <go-repo-dir>   (run from the Sundown repo root)
set -eu

repo=${1:?usage: $0 <repo-dir>}
image=sundown-go-target:1.27

docker build -f docker/go-target.Dockerfile -t "$image" .

# Fresh volumes so the first run is cold.
docker volume rm sundown-gocache-v2 sundown-gomod-v2 >/dev/null 2>&1 || true

run_build() {
  start=$(date +%s)
  docker run --rm \
    -e GITALY_TESTING_GIT_BINARY=/usr/bin/git \
    -v "$repo:/src" \
    -v sundown-gomod-v2:/cache/go-mod \
    -v sundown-gocache-v2:/cache/go-build \
    -w /src "$image" \
    sh -c "git config --global --add safe.directory /src; 'go' 'build' './pkg/services/featuremgmt/...'" >&2
  end=$(date +%s)
  echo $((end - start))
}

first=$(run_build)
second=$(run_build)
echo "first run:  ${first}s"
echo "second run: ${second}s"

# second*3 <= first  (integer seconds; treat 0 as 1 to avoid a trivially passing zero)
[ "$second" -lt 1 ] && second=1
if [ $((second * 3)) -le "$first" ]; then
  echo "OK: cache is effective"
else
  echo "FAIL: second run is not at least 3x faster" >&2
  exit 1
fi
