# Go target image for KubeVirt: some packages use cgo bindings for libvirt and libnbd.
# Build first: docker build -f docker/go-target.Dockerfile -t sundown-go-target:1.27 .
# Then:        docker build -f docker/kubevirt-target.Dockerfile -t sundown-kubevirt-target:1.27 docker
FROM sundown-go-target:1.27
USER root
RUN apt-get update && apt-get install -y --no-install-recommends libvirt-dev libnbd-dev pkg-config && rm -rf /var/lib/apt/lists/*
USER sundown
