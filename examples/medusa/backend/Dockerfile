FROM node:22.22.3-alpine
WORKDIR /app
COPY package.json ./
RUN npm install --no-audit --no-fund
COPY medusa-config.ts tsconfig.json start.sh ./
EXPOSE 9000
CMD ["sh", "start.sh"]
