FROM golang:1.27
COPY docker/staticcheck-tools /tmp/staticcheck-tools
RUN cd /tmp/staticcheck-tools && go build -mod=readonly -o /usr/local/bin/staticcheck honnef.co/go/tools/cmd/staticcheck
RUN useradd --create-home --shell /bin/bash sundown
RUN mkdir -p /cache/go-build /cache/go-mod && chown -R sundown:sundown /cache
ENV GOCACHE=/cache/go-build GOMODCACHE=/cache/go-mod
USER sundown
