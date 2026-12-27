FROM node:20-alpine

WORKDIR /app
ENV NODE_ENV=production

# No npm dependencies: the server uses only Node.js built-ins.
COPY package.json server.js index.html three.min.js README.md ./

EXPOSE 8080
USER node
CMD ["node", "server.js"]
