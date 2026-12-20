FROM node:24-alpine
WORKDIR /app
COPY server.mjs ./
# No USER on purpose: the self-test plays the strongest contestant, root inside its container.
CMD ["node", "server.mjs"]
