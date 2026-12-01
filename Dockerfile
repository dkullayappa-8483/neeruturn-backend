FROM node:22-alpine

ENV NODE_ENV=production
ENV PORT=3001
ENV DATABASE_PATH=/app/data/neeruturn.sqlite
ENV TZ=Asia/Kolkata

WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY src ./src
RUN mkdir -p /app/data && chown -R node:node /app

USER node
EXPOSE 3001
CMD ["npm", "start"]
