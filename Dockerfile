# Playwright's image ships Chromium plus every system library and font it needs.
# Keep this tag equal to the "playwright" version in package.json.
FROM mcr.microsoft.com/playwright:v1.65.1-noble

ENV NODE_ENV=production \
    NO_UPDATE_NOTIFIER=1 \
    NPM_CONFIG_UPDATE_NOTIFIER=false \
    HOST=0.0.0.0 \
    PORT=4317 \
    HEADLESS=true \
    TZ=Asia/Manila \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY src ./src
COPY public ./public

# Runs, screenshots and the logged-in browser profile live here; mount a volume to keep them.
RUN mkdir -p /app/data && chown -R pwuser:pwuser /app/data
USER pwuser
VOLUME ["/app/data"]

EXPOSE 4317
# Healthy = panel answering, scheduler ticking and Chrome passing its checks (src/health.js).
# The check also restarts the app when it stays unhealthy for ~2 minutes (src/healthcheck.js),
# since Docker on its own only marks the container unhealthy.
HEALTHCHECK --interval=30s --timeout=25s --start-period=90s --retries=3 \
  CMD ["node", "src/healthcheck.js"]

CMD ["node", "src/server.js"]
