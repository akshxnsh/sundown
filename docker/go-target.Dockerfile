FROM golang:1.27
RUN go install honnef.co/go/tools/cmd/staticcheck@2025.1.1 && cp /go/bin/staticcheck /usr/local/bin/staticcheck
RUN useradd --create-home --shell /bin/bash sundown
USER sundown
