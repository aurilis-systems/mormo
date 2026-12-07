#!/usr/bin/env bash
# Local speech-to-text for voice notes: whisper.cpp built from a pinned tag, plus a
# checksum-verified model. Audio never leaves the host. Run on the host as root:
#   ssh "$MORMO_HOST" "sudo bash -s" < scripts/setup-whisper.sh
set -euo pipefail

TAG=v1.9.5
MODEL=ggml-large-v3-turbo-q8_0.bin
MODEL_SHA256=317eb69c11673c9de1e1f0d459b253999804ec71ac4c23c17ecf5fbe24e259a1

command -v cmake >/dev/null || DEBIAN_FRONTEND=noninteractive apt-get install -y -q cmake >/dev/null
command -v ffmpeg >/dev/null || DEBIAN_FRONTEND=noninteractive apt-get install -y -q ffmpeg >/dev/null

install -d -m 0755 /opt/whisper/bin /opt/whisper/models
if ! /opt/whisper/bin/whisper-cli --help >/dev/null 2>&1 || [ "$(cat /opt/whisper/VERSION 2>/dev/null)" != "$TAG" ]; then
  src=$(mktemp -d); trap 'rm -rf "$src"' EXIT
  git clone -q --depth 1 --branch "$TAG" https://github.com/ggml-org/whisper.cpp "$src"
  cmake -S "$src" -B "$src/build" -DCMAKE_BUILD_TYPE=Release -DGGML_NATIVE=ON -DBUILD_SHARED_LIBS=OFF \
    -DWHISPER_BUILD_TESTS=OFF -DWHISPER_BUILD_SERVER=OFF >/dev/null
  cmake --build "$src/build" --target whisper-cli -j"$(nproc)" >/dev/null
  install -m 0755 "$src/build/bin/whisper-cli" /opt/whisper/bin/whisper-cli
  echo "$TAG" > /opt/whisper/VERSION
fi

if ! echo "$MODEL_SHA256  /opt/whisper/models/$MODEL" | sha256sum -c --status 2>/dev/null; then
  curl -fsSL -o "/opt/whisper/models/$MODEL.part" "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/$MODEL"
  echo "$MODEL_SHA256  /opt/whisper/models/$MODEL.part" | sha256sum -c --status
  mv "/opt/whisper/models/$MODEL.part" "/opt/whisper/models/$MODEL"
fi
chmod 0644 /opt/whisper/models/*.bin
echo "whisper $(cat /opt/whisper/VERSION), model $MODEL verified"
