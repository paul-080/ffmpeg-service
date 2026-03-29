FROM node:20-alpine

# Install FFmpeg and fonts
RUN apk add --no-cache \
    ffmpeg \
    ttf-freefont \
    fontconfig \
    curl

WORKDIR /app

COPY package.json ./
RUN npm install --production

COPY ffmpeg-service.js ./

RUN mkdir -p /tmp/ffmpeg-service /tmp/ffmpeg-output

EXPOSE 3001

HEALTHCHECK --interval=30s --timeout=10s --retries=3 \
  CMD curl -f http://localhost:3001/health || exit 1

CMD ["node", "ffmpeg-service.js"]
