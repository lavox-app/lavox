#!/usr/bin/env bash
# Downloads the diarization models (sherpa-onnx GitHub releases, MIT license).
# Target: server/models/. The Dockerfile runs it at build time; locally, run it by hand.
set -euo pipefail

DIR="$(cd "$(dirname "$0")" && pwd)/models"
mkdir -p "$DIR"
cd "$DIR"
STAGE="$(mktemp -d "$DIR/.model-download.XXXXXX")"
trap 'rm -rf "$STAGE"' EXIT

SEG_URL="https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-segmentation-models/sherpa-onnx-pyannote-segmentation-3-0.tar.bz2"
# Note: the typo in the release tag ("recongition") is how k2-fsa published it.
EMB_URL="https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-recongition-models/nemo_en_titanet_large.onnx"

if [ ! -s sherpa-onnx-pyannote-segmentation-3-0/model.onnx ]; then
  echo "[1/2] pyannote segmentation-3.0 (ONNX, ~6 MB)..."
  curl -fL --retry 2 -o "$STAGE/seg.tar.bz2" "$SEG_URL"
  tar xjf "$STAGE/seg.tar.bz2" -C "$STAGE"
  test -s "$STAGE/sherpa-onnx-pyannote-segmentation-3-0/model.onnx"
  mkdir -p sherpa-onnx-pyannote-segmentation-3-0
  mv "$STAGE/sherpa-onnx-pyannote-segmentation-3-0/model.onnx" \
    sherpa-onnx-pyannote-segmentation-3-0/model.onnx
else
  echo "[1/2] segmentation model already present."
fi

if [ ! -s nemo_en_titanet_large.onnx ]; then
  echo "[2/2] NeMo TitaNet-large embedding (~97 MB)..."
  curl -fL --retry 2 -o "$STAGE/nemo_en_titanet_large.onnx" "$EMB_URL"
  test -s "$STAGE/nemo_en_titanet_large.onnx"
  mv "$STAGE/nemo_en_titanet_large.onnx" nemo_en_titanet_large.onnx
else
  echo "[2/2] embedding model already present."
fi

echo "Done: $DIR"
