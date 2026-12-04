# Tor SOCKS proxy for the robot's browser (compose profile "tor"). Built here from Alpine's own
# tor package rather than pulled as a third-party image.
FROM alpine:3

RUN apk add --no-cache tor curl \
 && mkdir -p /var/lib/tor \
 && chown -R tor:tor /var/lib/tor \
 && chmod 700 /var/lib/tor

COPY --chmod=755 entrypoint.sh /entrypoint.sh

USER tor
VOLUME ["/var/lib/tor"]
EXPOSE 9050

# Healthy = a request through Tor reaches the web and leaves from a Tor exit.
HEALTHCHECK --interval=60s --timeout=30s --start-period=120s --retries=3 \
  CMD curl -sf --max-time 25 --socks5-hostname 127.0.0.1:9050 https://check.torproject.org/api/ip | grep -q '"IsTor":true' || exit 1

ENTRYPOINT ["/entrypoint.sh"]
