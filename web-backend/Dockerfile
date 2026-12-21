FROM node:24-bookworm-slim
WORKDIR /app
COPY web-backend/package.json web-backend/package-lock.json ./web-backend/
RUN npm ci --omit=dev --prefix web-backend --no-fund && ln -s web-backend/node_modules node_modules
COPY shared/quote.js shared/orderLifecycle.js shared/printPdf.js shared/printPdfWorker.js ./shared/
COPY customer-web/index.html customer-web/styles.css customer-web/app.js customer-web/core.js customer-web/quote.js customer-web/service.js customer-web/local-retention.js customer-web/pdf-worker.js customer-web/paper-mark.png ./customer-web/
COPY customer-web/vendor/pdf-lib.min.js customer-web/vendor/pdf-lib.LICENSE.md ./customer-web/vendor/
COPY customer-web/fonts/ ./customer-web/fonts/
COPY customer-web/icons/ ./customer-web/icons/
COPY web-backend/server.cjs web-backend/wechat.cjs web-backend/printer.cjs web-backend/schema.sql ./web-backend/
COPY web-backend/public/ ./web-backend/public/
ENV NODE_ENV=production PORT=8092 MILO_BIND=0.0.0.0 MILO_DATA_DIR=/data
USER node
HEALTHCHECK --interval=30s --timeout=3s CMD node -e "fetch('http://127.0.0.1:8092/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "web-backend/server.cjs"]
