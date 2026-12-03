#!/bin/sh
#
# Initialise the sandy VM snapshot: install certificates, Node.js,
# Aube, workspace dependencies, and profile.d environment scripts.
#
# Usage: init.sh <step>
#   Steps: prerequisites, certificates, nodejs, aube, workspace,
#          profiles, dependencies, all

set -eu

readonly BOOTSTRAP=/tmp/bootstrap
readonly CERT_FILE="${BOOTSTRAP}/certs/nscacert.pem"
readonly INSTALL_MAX_ATTEMPTS=3
readonly INSTALL_RETRY_DELAY=2

prerequisites() {
  echo "[--> install prerequisites"
  apt-get update -qq
  apt-get install -y --no-install-recommends ca-certificates
  apt-get clean -y
}

certificates() {
  echo "[--> add additional root certificates (if Netskope is in use)"
  if [ -f "${CERT_FILE}" ]; then
    echo "Installing Netskope MitM certificates..."
    mkdir -p /usr/local/share/ca-certificates
    cp "${CERT_FILE}" /usr/local/share/ca-certificates/netskope.crt

    if ! command -v update-ca-certificates > /dev/null; then
      apt-get update
      apt-get install --yes ca-certificates
      rm -rf /var/lib/apt/lists/*
    fi

    update-ca-certificates
  else
    echo "No Netskope certificate found, skipping"
  fi
}

nodejs() {
  echo "[--> install Node.js"
  readonly NODE_VERSION=v26.13.1
  readonly NODE_ARCH=linux-arm64
  readonly NODE_URL="https://nodejs.org/dist/${NODE_VERSION}/node-${NODE_VERSION}-${NODE_ARCH}.tar.xz"
  echo "Installing Node.js ${NODE_VERSION}..."
  apt-get install -y --no-install-recommends curl xz-utils
  curl -fsSL "${NODE_URL}" | tar -xJ -C /usr --strip-components=1
  apt-get clean -y
}

setup_aube() {
  echo "[--> install Aube"
  npm install -g --ignore-scripts=false @endevco/aube@latest
}

workspace() {
  echo "[--> setup workspace runtime environment"
  mkdir -p /workspace
  cp -R "${BOOTSTRAP}/workspace/." /workspace/
  chmod +x /workspace/entrypoint
}

profiles() {
  echo "[--> setup profile scripts for environment configuration"
  for f in "${BOOTSTRAP}"/*.sh; do
    [ "$(basename "${f}")" = "init.sh" ] && continue
    cp "${f}" /etc/profile.d/
  done
}

dependencies() {
  echo "[--> install workspace dependencies"
  cd /workspace
  attempt=1
  while [ "${attempt}" -le "${INSTALL_MAX_ATTEMPTS}" ]; do
    set -- \
      --network-concurrency=16 \
      --fetch-retries=6 \
      --fetch-retry-factor=2 \
      --fetch-retry-mintimeout=1000 \
      --fetch-retry-maxtimeout=10000
    if [ "${attempt}" -gt 1 ]; then
      echo "Retrying install (${attempt}/${INSTALL_MAX_ATTEMPTS})..." >&2
      set -- --prefer-offline "$@"
    fi
    if aube install "$@"; then
      return 0
    fi
    if [ "${attempt}" -lt "${INSTALL_MAX_ATTEMPTS}" ]; then
      sleep "${INSTALL_RETRY_DELAY}"
    fi
    attempt=$((attempt + 1))
  done
  return 1
}

run_all() {
  prerequisites
  certificates
  nodejs
  setup_aube
  workspace
  profiles
  dependencies
}

main() {
  case "${1:-}" in
    prerequisites) prerequisites ;;
    certificates) certificates ;;
    nodejs) nodejs ;;
    aube) setup_aube ;;
    workspace) workspace ;;
    profiles) profiles ;;
    dependencies) dependencies ;;
    all) run_all ;;
    *)
      echo "Usage: init.sh <step>" >&2
      echo "  Steps: prerequisites, certificates, nodejs, aube," >&2
      echo "         workspace, profiles, dependencies, all" >&2
      exit 1
      ;;
  esac
}

main "$@"
