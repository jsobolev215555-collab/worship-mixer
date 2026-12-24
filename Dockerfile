# Worship Mixer — сервер для VPS (без Ableton, режим «Текст» работает полностью)
FROM node:20-alpine
WORKDIR /app
COPY package.json ./
COPY server ./server
COPY remote-script ./remote-script
ENV WM_DATA_DIR=/data
VOLUME ["/data"]
EXPOSE 8080
CMD ["node", "server/server.js"]
