FROM node:26-alpine
WORKDIR /app
COPY server ./server
# The data folder belongs to the ordinary user the program runs as, and so does a new volume put there.
RUN mkdir /data && chown node:node /data && chmod 700 /data
ENV NODE_ENV=production SCHOOL_TEST_ONLINE=1 SCHOOL_TEST_DATA=/data
USER node
EXPOSE 4747
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:4747/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "server/online.js"]
