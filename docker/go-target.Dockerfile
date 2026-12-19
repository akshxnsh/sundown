FROM golang:1.27
RUN go install honnef.co/go/tools/cmd/staticcheck@latest && cp /go/bin/staticcheck /usr/local/bin/staticcheck
