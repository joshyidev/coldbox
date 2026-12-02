#!/bin/sh
# Runs as root when the container starts. It blocks every outbound connection,
# then starts the app as the unprivileged `node` user, which has no
# capabilities and so cannot change the rules.
set -eu

for ipt in iptables ip6tables; do
  if ! "$ipt" -F OUTPUT; then
    echo "coldbox: could not set firewall rules; the container needs the NET_ADMIN capability (cap_add in compose.yaml)" >&2
    exit 1
  fi
  # Let through replies on connections that came in through the published
  # port; anything the container starts itself is dropped.
  "$ipt" -A OUTPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
  "$ipt" -P OUTPUT DROP
done

exec su-exec node "$@"
