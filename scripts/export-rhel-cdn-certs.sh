#!/usr/bin/env bash
#
# Export / renew / disconnect Red Hat CDN entitlement PEMs via a durable
# Podman UBI9 container for gnome-release-monitor.
#
# Modes:
#   setup|renew   Register (or re-register) and copy PEMs; keep consumer registered
#   refresh       Refresh entitlements in existing registered container; re-copy PEMs
#   disconnect    Unregister, remove container, delete local PEMs
#
# Usage:
#   ./scripts/export-rhel-cdn-certs.sh setup
#   ./scripts/export-rhel-cdn-certs.sh renew
#   ./scripts/export-rhel-cdn-certs.sh refresh
#   ./scripts/export-rhel-cdn-certs.sh disconnect
#   RH_USER=myuser RH_PASSWORD=secret ./scripts/export-rhel-cdn-certs.sh setup
#
# Legacy one-shot (unregister after export):
#   UNREGISTER_AFTER=1 ./scripts/export-rhel-cdn-certs.sh setup
#
# Never commit credentials. Prefer a prompt; env vars are for that run only.
#
# Prerequisites:
#   - podman
#   - Active Red Hat Developer (or other) subscription with BaseOS content access
#     https://developers.redhat.com/
#
set -euo pipefail

DEST_DIR="${DEST_DIR:-${HOME}/.config/release-monitor/certs}"
IMAGE="${IMAGE:-registry.access.redhat.com/ubi9/ubi}"
# App-managed default: keep the consumer registered for renewals.
# Set UNREGISTER_AFTER=1 for legacy one-shot CLI hygiene.
UNREGISTER_AFTER="${UNREGISTER_AFTER:-0}"
# Back-compat with earlier KEEP_REGISTERED=1 (implies keep registered).
if [[ "${KEEP_REGISTERED:-0}" == "1" ]]; then
    UNREGISTER_AFTER=0
fi
CONTAINER_NAME="${CONTAINER_NAME:-release-monitor-rhsm}"
MODE="${1:-setup}"
WORKDIR=""
# Track whether this invocation created a fresh container that should be
# cleaned up on failure (setup without durable keep).
CREATED_CONTAINER=0

die() {
    echo "ERROR: $*" >&2
    exit 1
}

need_cmd() {
    command -v "$1" >/dev/null 2>&1 || die "required command not found: $1"
}

cleanup_workdir() {
    if [[ -n "${WORKDIR}" && -d "${WORKDIR}" ]]; then
        rm -rf "${WORKDIR}"
    fi
}

cleanup_on_exit() {
    local ec=$?
    cleanup_workdir
    # On failure during setup with unregister-after, remove the temp container
    if [[ "${ec}" -ne 0 && "${UNREGISTER_AFTER}" == "1" && "${CREATED_CONTAINER}" == "1" ]]; then
        if podman container exists "${CONTAINER_NAME}" 2>/dev/null; then
            podman exec "${CONTAINER_NAME}" subscription-manager unregister >/dev/null 2>&1 || true
            podman rm -f "${CONTAINER_NAME}" >/dev/null 2>&1 || true
        fi
    fi
    exit "${ec}"
}
trap cleanup_on_exit EXIT

usage() {
    cat <<EOF
Usage: $0 [setup|renew|refresh|disconnect]

  setup|renew   Register with RHSM (prompts for credentials), copy PEMs, keep registered
  refresh       Refresh entitlements in existing container and re-copy PEMs
  disconnect    Unregister, remove container, delete local PEMs

Environment:
  RH_USER / RH_PASSWORD   Credentials (prompted if unset; required for setup/renew)
  DEST_DIR                PEM install directory (default: ~/.config/release-monitor/certs)
  IMAGE                   Container image (default: ubi9/ubi)
  CONTAINER_NAME          Durable container name (default: release-monitor-rhsm)
  UNREGISTER_AFTER=1      Legacy one-shot: unregister and remove container after setup
EOF
}

install_pems_from_container() {
    WORKDIR="$(mktemp -d "${TMPDIR:-/tmp}/release-monitor-certs.XXXXXX")"
    mkdir -p "${WORKDIR}/entitlement" "${WORKDIR}/ca"

    echo "Copying entitlement PEMs from container ..."
    podman cp "${CONTAINER_NAME}:/etc/pki/entitlement/." "${WORKDIR}/entitlement/"
    podman cp "${CONTAINER_NAME}:/etc/rhsm/ca/redhat-uep.pem" "${WORKDIR}/ca/redhat-uep.pem"

    local key_file cert_file ca_file
    key_file="$(find "${WORKDIR}/entitlement" -maxdepth 1 -name '*-key.pem' | sort | tail -n1)"
    [[ -n "${key_file}" && -f "${key_file}" ]] || die "No *-key.pem found in exported entitlements"
    cert_file="${key_file%-key.pem}.pem"
    [[ -f "${cert_file}" ]] || die "Matching cert not found for ${key_file}"
    ca_file="${WORKDIR}/ca/redhat-uep.pem"
    [[ -f "${ca_file}" ]] || die "redhat-uep.pem not found"

    mkdir -p "${DEST_DIR}"
    # Remove previous entitlement pairs so auto-detect picks a single fresh set
    find "${DEST_DIR}" -maxdepth 1 \( -name '*.pem' -o -name '*-key.pem' \) -type f -delete 2>/dev/null || true

    local cert_basename key_basename
    cert_basename="$(basename "${cert_file}")"
    key_basename="$(basename "${key_file}")"
    install -m 0644 "${cert_file}" "${DEST_DIR}/${cert_basename}"
    install -m 0600 "${key_file}" "${DEST_DIR}/${key_basename}"
    install -m 0644 "${ca_file}" "${DEST_DIR}/redhat-uep.pem"

    cleanup_workdir
    WORKDIR=""

    echo
    echo "Installed CDN certs:"
    echo "  ${DEST_DIR}/${cert_basename}"
    echo "  ${DEST_DIR}/${key_basename}"
    echo "  ${DEST_DIR}/redhat-uep.pem"
}

# Older builds named the container release-monitor-rhsm-<pid>. Adopt that
# so refresh/renew do not create a second consumer while copying dead PEMs.
find_existing_rhsm_container() {
    if podman container exists "${CONTAINER_NAME}" 2>/dev/null; then
        echo "${CONTAINER_NAME}"
        return 0
    fi
    local found
    found="$(podman ps -a --format '{{.Names}}' 2>/dev/null | grep -E '^release-monitor-rhsm(-[0-9]+)?$' | head -n1 || true)"
    if [[ -n "${found}" ]]; then
        echo "${found}"
        return 0
    fi
    return 1
}

ensure_restart_policy() {
    podman update --restart unless-stopped "${CONTAINER_NAME}" >/dev/null 2>&1 || true
}

ensure_container_running() {
    local existing=""
    if existing="$(find_existing_rhsm_container)"; then
        if [[ "${existing}" != "${CONTAINER_NAME}" ]]; then
            echo "Adopting existing container ${existing} as ${CONTAINER_NAME} ..."
            podman stop "${existing}" >/dev/null 2>&1 || true
            if podman rename "${existing}" "${CONTAINER_NAME}" >/dev/null 2>&1; then
                :
            else
                CONTAINER_NAME="${existing}"
            fi
        fi
        local state
        state="$(podman inspect -f '{{.State.Status}}' "${CONTAINER_NAME}" 2>/dev/null || echo missing)"
        if [[ "${state}" != "running" ]]; then
            echo "Starting existing container ${CONTAINER_NAME} ..."
            podman start "${CONTAINER_NAME}" >/dev/null
        fi
        ensure_restart_policy
        return 0
    fi
    return 1
}

# True when Candlepin still knows this consumer. Local PEMs can look valid
# for a year after the server profile is deleted; CDN then returns 403.
consumer_is_valid() {
    local out
    out="$(podman exec "${CONTAINER_NAME}" subscription-manager identity 2>&1 || true)"
    if grep -qi 'deleted from the server' <<<"${out}"; then
        echo "${out}" >&2
        return 1
    fi
    grep -qi 'system identity:' <<<"${out}"
}

verify_cdn_canary() {
    if ! command -v curl >/dev/null 2>&1; then
        echo "Skipping CDN canary (curl not found)"
        return 0
    fi
    local cert_file key_file ca_file code
    key_file="$(find "${DEST_DIR}" -maxdepth 1 -name '*-key.pem' | sort | tail -n1)"
    [[ -n "${key_file}" && -f "${key_file}" ]] || return 0
    cert_file="${key_file%-key.pem}.pem"
    ca_file="${DEST_DIR}/redhat-uep.pem"
    [[ -f "${cert_file}" && -f "${ca_file}" ]] || return 0
    code="$(curl -sS --ipv4 --http1.1 \
        --cert "${cert_file}" --key "${key_file}" --cacert "${ca_file}" \
        -A 'libdnf (Release Monitor; generic; Linux.x86_64)' \
        -o /dev/null -w '%{http_code}' \
        --max-time 30 \
        'https://cdn.redhat.com/content/dist/rhel9/9/x86_64/baseos/os/repodata/repomd.xml' \
        || echo 000)"
    if [[ "${code}" != "200" ]]; then
        echo "CDN canary HTTP ${code} (expected 200). Entitlement is not authorized." >&2
        return 1
    fi
    echo "CDN canary OK (HTTP 200)"
}

prompt_credentials() {
    if [[ -z "${RH_USER:-}" ]]; then
        read -r -p "Red Hat username: " RH_USER
    fi
    [[ -n "${RH_USER}" ]] || die "Red Hat username is required"

    if [[ -z "${RH_PASSWORD:-}" ]]; then
        read -r -s -p "Red Hat password: " RH_PASSWORD
        echo
    fi
    [[ -n "${RH_PASSWORD}" ]] || die "Red Hat password is required"
}

register_in_container() {
    echo "Registering with Red Hat Subscription Manager ..."
    # Pass the variable names, not the values. `podman exec -e NAME=value`
    # puts the password in podman's argv, which other local users can read.
    # subscription-manager's --password likewise lands in the child argv, so
    # the password is written to its prompt on a pty instead.
    if ! podman exec -i \
        -e RH_USER \
        -e RH_PASSWORD \
        "${CONTAINER_NAME}" \
        bash -s <<'EOS'
set -euo pipefail
if ! command -v subscription-manager >/dev/null 2>&1; then
    echo "subscription-manager missing in image" >&2
    exit 1
fi
if ! command -v python3 >/dev/null 2>&1; then
    echo "python3 missing in image" >&2
    exit 1
fi

subscription-manager clean >/dev/null 2>&1 || true
subscription-manager unregister >/dev/null 2>&1 || true

python3 - <<'PY'
import os, pty, select, sys

user = os.environ.get("RH_USER", "")
password = os.environ.pop("RH_PASSWORD", "")
os.environ.pop("RH_USER", None)
if not user or not password:
    sys.stderr.write("missing credentials\n")
    sys.exit(1)

cmd = [
    "subscription-manager", "register",
    "--username", user,
    "--name", "release-monitor-cdn",
]
pid, fd = pty.fork()
if pid == 0:
    os.execvp(cmd[0], cmd)

sent = False
collected = b""
while True:
    try:
        ready, _, _ = select.select([fd], [], [], 90)
    except InterruptedError:
        continue
    if not ready:
        try:
            os.kill(pid, 15)
        except OSError:
            pass
        sys.stderr.write("registration timed out waiting for subscription-manager\n")
        sys.exit(1)
    try:
        chunk = os.read(fd, 4096)
    except OSError:
        break
    if not chunk:
        break
    collected += chunk
    if not sent and b"assword" in collected.lower():
        os.write(fd, password.encode() + b"\n")
        sent = True

_, status = os.waitpid(pid, 0)
code = os.waitstatus_to_exitcode(status)
text = collected.decode("utf-8", "replace").replace(password, "[redacted]")
if code != 0:
    sys.stderr.write(text[-4000:])
    sys.exit(code)
if not sent:
    sys.stderr.write("subscription-manager exited without a password prompt\n")
    sys.stderr.write(text[-2000:])
    sys.exit(1)
PY

unset RH_USER RH_PASSWORD
subscription-manager attach --auto >/dev/null 2>&1 || true
subscription-manager refresh >/dev/null 2>&1 || true

for i in $(seq 1 30); do
    if find /etc/pki/entitlement -maxdepth 1 -name "*-key.pem" 2>/dev/null | grep -q .; then
        exit 0
    fi
    sleep 1
done
echo "No entitlement PEMs found under /etc/pki/entitlement after register" >&2
ls -la /etc/pki/entitlement >&2 || true
subscription-manager status >&2 || true
exit 1
EOS
    then
        die "subscription-manager registration / entitlement export failed (is Developer Subscription active?)"
    fi
    if ! consumer_is_valid; then
        die "RHSM registration finished but the consumer identity is not valid on the server"
    fi
}

refresh_in_container() {
    echo "Refreshing entitlements in ${CONTAINER_NAME} ..."
    if ! consumer_is_valid; then
        echo "RHSM consumer is not valid on the server; re-register required" >&2
        return 2
    fi
    if ! podman exec "${CONTAINER_NAME}" bash -c '
        set -euo pipefail
        if ! command -v subscription-manager >/dev/null 2>&1; then
            echo "subscription-manager missing in image" >&2
            exit 1
        fi
        subscription-manager refresh >/dev/null 2>&1 || true
        subscription-manager attach --auto >/dev/null 2>&1 || true
        if ! find /etc/pki/entitlement -maxdepth 1 -name "*-key.pem" 2>/dev/null | grep -q .; then
            echo "No entitlement PEMs after refresh; re-register required" >&2
            exit 2
        fi
    '; then
        return 1
    fi
    if ! consumer_is_valid; then
        echo "RHSM consumer became invalid during refresh; re-register required" >&2
        return 2
    fi
    return 0
}

do_setup() {
    need_cmd podman
    need_cmd install
    need_cmd find
    need_cmd chmod
    prompt_credentials

    echo "Pulling ${IMAGE} ..."
    podman pull "${IMAGE}"

    if ensure_container_running; then
        echo "Reusing durable container ${CONTAINER_NAME}"
    else
        echo "Starting durable container ${CONTAINER_NAME} ..."
        podman run -d --restart unless-stopped --name "${CONTAINER_NAME}" "${IMAGE}" sleep infinity >/dev/null
        CREATED_CONTAINER=1
    fi

    register_in_container
    install_pems_from_container
    if ! verify_cdn_canary; then
        die "CDN rejected the new entitlement (HTTP 403). Check that the Red Hat account has BaseOS content access."
    fi

    if [[ "${UNREGISTER_AFTER}" == "1" ]]; then
        echo "UNREGISTER_AFTER=1: unregistering and removing container."
        podman exec "${CONTAINER_NAME}" subscription-manager unregister >/dev/null 2>&1 || true
        podman rm -f "${CONTAINER_NAME}" >/dev/null 2>&1 || true
        CREATED_CONTAINER=0
    else
        echo "Consumer kept registered in container ${CONTAINER_NAME} for future renewals."
        echo "Use: $0 refresh   to renew PEMs without re-entering password"
        echo "Use: $0 disconnect to unregister and remove certs"
    fi
    echo "OK"
}

do_refresh() {
    need_cmd podman
    need_cmd install
    need_cmd find
    need_cmd chmod

    if ! ensure_container_running; then
        die "Container ${CONTAINER_NAME} not found. Run: $0 setup"
    fi

    if ! refresh_in_container; then
        die "Refresh failed. Run: $0 renew (with credentials)"
    fi
    install_pems_from_container
    if ! verify_cdn_canary; then
        die "CDN still returns 403 after refresh. Run: $0 renew (with credentials)"
    fi
    echo "OK"
}

do_disconnect() {
    need_cmd podman || true

    # Also remove older PID-suffixed containers left from earlier script versions
    if command -v podman >/dev/null 2>&1; then
        local extra
        while IFS= read -r extra; do
            [[ -n "${extra}" ]] || continue
            echo "Removing leftover container ${extra} ..."
            podman exec "${extra}" subscription-manager unregister >/dev/null 2>&1 || true
            podman rm -f "${extra}" >/dev/null 2>&1 || true
        done < <(podman ps -a --format '{{.Names}}' 2>/dev/null | grep -E '^release-monitor-rhsm(-[0-9]+)?$' || true)
    fi

    if [[ -d "${DEST_DIR}" ]]; then
        echo "Removing local PEMs under ${DEST_DIR} ..."
        find "${DEST_DIR}" -maxdepth 1 \( -name '*.pem' -o -name '*-key.pem' \) -type f -delete 2>/dev/null || true
    fi
    echo "OK"
}

case "${MODE}" in
    setup|renew)
        do_setup
        ;;
    refresh)
        do_refresh
        ;;
    disconnect)
        do_disconnect
        ;;
    -h|--help|help)
        usage
        exit 0
        ;;
    *)
        usage >&2
        die "unknown mode: ${MODE}"
        ;;
esac
