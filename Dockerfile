FROM node:20-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY server.js ./server.js
USER node
EXPOSE 10000
CMD ["node", "server.js"]

