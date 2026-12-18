#!/usr/bin/env bash
# Resource Ceiling Verification Script (Spec V2.0 Section 13.2)
# Target: Total RAM used (excluding cache/buffer) < 750 MB; 2 Node processes < 600 MB
set -euo pipefail

echo "=== RAM & Swap Footprint ==="
free -h

echo "=== Top Memory Processes ==="
ps aux --sort=-%mem | head -n 6

echo "=== Systemd Service Memory ==="
systemctl show connector-server --property=MemoryCurrent,MemoryHigh,MemoryMax 2>/dev/null || true
systemctl show connector-worker --property=MemoryCurrent,MemoryHigh,MemoryMax 2>/dev/null || true

echo "=== Platform Health (/healthz) ==="
if command -v jq >/dev/null 2>&1; then
  curl -fsS http://127.0.0.1:3000/healthz | jq .
else
  curl -fsS http://127.0.0.1:3000/healthz
  echo ""
fi
