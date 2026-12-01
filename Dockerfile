FROM node:20-alpine
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev
COPY server.mjs ./
COPY lib ./lib
COPY app ./app
CMD ["node", "server.mjs"]








