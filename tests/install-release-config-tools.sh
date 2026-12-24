#!/usr/bin/env bash
set -euo pipefail

# Linux x64. SOPS digest is from the upstream v3.12.2 release checksum manifest.
destination=${1:?provide a tools directory}
mkdir -p "$destination"
cd "$destination"
curl -fsSLo sops-v3.12.2.linux.amd64 https://github.com/getsops/sops/releases/download/v3.12.2/sops-v3.12.2.linux.amd64
echo '14e2e1ba3bef31e74b70cf0b674f6443c80f6c5f3df15d05ffc57c34851b4998  sops-v3.12.2.linux.amd64' | sha256sum --check --strict
install -m 0755 sops-v3.12.2.linux.amd64 sops
rm sops-v3.12.2.linux.amd64

curl -fsSLo age-v1.3.1-linux-amd64.tar.gz https://github.com/FiloSottile/age/releases/download/v1.3.1/age-v1.3.1-linux-amd64.tar.gz
echo 'bdc69c09cbdd6cf8b1f333d372a1f58247b3a33146406333e30c0f26e8f51377  age-v1.3.1-linux-amd64.tar.gz' | sha256sum --check --strict
tar -xzf age-v1.3.1-linux-amd64.tar.gz --strip-components=1 age/age-keygen
rm age-v1.3.1-linux-amd64.tar.gz
