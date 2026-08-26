FROM node:22-bookworm

WORKDIR /app

COPY package*.json ./
RUN rm -rf node_modules package-lock.json && npm install --include=optional --no-audit --no-fund

COPY . .

ENV VITE_API_TARGET=http://backend:8000

EXPOSE 5174

CMD ["npm", "run", "dev", "--", "--host", "0.0.0.0", "--port", "5174", "--strictPort"]
