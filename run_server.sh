#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

if [[ -f "$SCRIPT_DIR/.env" ]]; then
  set -a
  # shellcheck disable=SC1091
  source "$SCRIPT_DIR/.env"
  set +a
fi

if [[ -z "${GOOGLE_CLOUD_PROJECT:-}" ]]; then
  echo "Error: GOOGLE_CLOUD_PROJECT is not set."
  echo "Export GOOGLE_CLOUD_PROJECT=<your-gcp-project-id> and run 'gcloud auth application-default login'."
  exit 1
fi

export PYTHONPATH="$SCRIPT_DIR"
PORT="${PORT:-8089}"

if [[ -x "$SCRIPT_DIR/.venv/bin/uvicorn" ]]; then
  UVICORN_BIN="$SCRIPT_DIR/.venv/bin/uvicorn"
else
  UVICORN_BIN="uvicorn"
fi

echo "Starting FastAPI + Gemini 3.8 Flash Live server on 0.0.0.0:${PORT} ..."
exec "$UVICORN_BIN" backend.app:app --host 0.0.0.0 --port "$PORT"
