#!/bin/sh
# Writes torrc from TOR_EXIT_COUNTRIES (e.g. "ph,sg,hk") and starts Tor.
# Exits are limited to those countries; with StrictNodes, Tor fails rather than use any other.
set -euf

raw="${TOR_EXIT_COUNTRIES:-}"
nodes=""
for c in $(printf '%s' "$raw" | tr ',' ' ' | tr 'A-Z' 'a-z'); do
  case "$c" in
    [a-z][a-z]) nodes="${nodes:+$nodes,}{$c}" ;;
    *) echo "TOR_EXIT_COUNTRIES: \"$c\" is not a two-letter country code (e.g. ph,sg,hk)" >&2; exit 1 ;;
  esac
done
if [ -z "$nodes" ]; then
  echo "TOR_EXIT_COUNTRIES is empty; set it in .env, e.g. TOR_EXIT_COUNTRIES=ph,sg,hk" >&2
  exit 1
fi

cat > /tmp/torrc <<TORRC
# Reachable only from the compose network (the port is never published to the host).
SocksPort 0.0.0.0:9050
SocksPolicy accept 127.0.0.0/8
SocksPolicy accept 10.0.0.0/8
SocksPolicy accept 172.16.0.0/12
SocksPolicy accept 192.168.0.0/16
SocksPolicy reject *
ExitNodes $nodes
StrictNodes 1
DataDirectory /var/lib/tor
Log notice stdout
TORRC

echo "Tor exits allowed only in: $nodes"
exec tor -f /tmp/torrc
