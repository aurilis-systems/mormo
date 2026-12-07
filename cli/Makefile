# The `mormo` client: one static linux/amd64 binary, no cgo, no dependencies beyond Go's own.
GO ?= go

.PHONY: build test vet install clean

build:
	CGO_ENABLED=0 GOOS=linux GOARCH=amd64 $(GO) build -trimpath -ldflags='-s -w' -o mormo .

test:
	$(GO) test ./...

vet:
	$(GO) vet ./...

# Run as root on the host (see README.md for the group and the service drop-in).
install: build
	install -m 0755 mormo /usr/local/bin/mormo

clean:
	rm -f mormo
