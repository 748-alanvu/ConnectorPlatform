#!/usr/bin/env bash
# Configure 2 GB Swap on Oracle Cloud VM (1 OCPU / 1 GB RAM, Ubuntu 24.04 LTS)
set -euo pipefail

if swapon --show | grep -q '/swapfile'; then
  echo "/swapfile is already active."
  free -h
  exit 0
fi

sudo fallocate -l 2G /swapfile
sudo chmod 600 /swapfile
sudo mkswap /swapfile
sudo swapon /swapfile

if ! grep -q '^/swapfile ' /etc/fstab; then
  echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab >/dev/null
fi

sudo sysctl vm.swappiness=10
if ! grep -q '^vm.swappiness=' /etc/sysctl.conf; then
  echo 'vm.swappiness=10' | sudo tee -a /etc/sysctl.conf >/dev/null
fi

echo "Swap 2 GB configured successfully:"
free -h
