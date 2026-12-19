# Speedup prompts (from docs/review/speedups.md)

Each file is a Tirion prompt body. Run it like `prompts/next`: `cat prompts/next/COMMON.txt prompts/speedups/sN-*.txt > prompts/sN.txt`, then `tirion --prompt @prompts/sN.txt --prompt-permission-mode fail-on-ask --cd .`; log it in `docs/tirion-log/`. Done check for all: `npm test`.

Order: s1, s0, s2, s3, then s5 (after the Sonar-in-parallel change is merged). s4 and s6 are optional. `scripts/bench-bindmount.sh` and S1's `scripts/verify-docker-cache.sh` run on the PC with Docker.
