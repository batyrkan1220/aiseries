FROM node:20-slim
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY . .
# сжать и запутать код Mini App (только на этапе сборки, сервер работает без зависимостей)
RUN npm i --no-save --no-package-lock html-minifier-terser@7 && node build.js && rm -rf node_modules
ENV DATA_DIR=/data NODE_ENV=production
EXPOSE 3000
CMD ["node", "server.js"]
