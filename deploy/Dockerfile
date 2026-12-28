FROM node:22-alpine

WORKDIR /app

COPY server/package.json ./server/package.json
RUN cd server && npm install --omit=dev

COPY server ./server
COPY web ./web
COPY agent ./agent
COPY controller ./controller
COPY shared ./shared

ENV NODE_ENV=production
ENV PORT=8080
ENV UDP_PORT=8080
ENV HOST=0.0.0.0

EXPOSE 8080/tcp
EXPOSE 8080/udp

CMD ["node", "server/src/index.js"]
