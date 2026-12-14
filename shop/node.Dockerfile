FROM node:22-alpine
WORKDIR /app
COPY gateway gateway
COPY cart cart
COPY payments payments
COPY visitors visitors
USER node
