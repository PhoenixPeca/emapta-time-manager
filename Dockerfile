# Playwright's image ships Chromium plus every system library and font it needs.
# Keep this tag equal to the "playwright" version in package.json.
FROM mcr.microsoft.com/playwright:v1.65.1-noble

ENV NODE_ENV=production \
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
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||4317)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "src/server.js"]
