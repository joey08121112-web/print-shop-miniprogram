FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends \
      libreoffice-writer libreoffice-calc libreoffice-impress poppler-utils \
      locales fontconfig \
      fonts-noto-cjk fonts-noto-cjk-extra \
      fonts-arphic-uming fonts-arphic-ukai \
      fonts-wqy-zenhei fonts-wqy-microhei \
      fonts-lxgw-wenkai \
      fonts-liberation2 fonts-crosextra-carlito fonts-crosextra-caladea \
      fonts-dejavu-core fonts-opensymbol fonts-stix fonts-symbola \
    && sed -i 's/^# *\(zh_CN.UTF-8\)/\1/' /etc/locale.gen \
    && locale-gen \
    && rm -rf /var/lib/apt/lists/*
COPY fonts-local.conf /etc/fonts/conf.d/90-milo-cjk-office.conf
RUN fc-cache -fv
WORKDIR /app
COPY convert.cjs server.cjs ./
USER node
ENV PORT=8080 LANG=zh_CN.UTF-8 LC_ALL=zh_CN.UTF-8
EXPOSE 8080
CMD ["node", "server.cjs"]
