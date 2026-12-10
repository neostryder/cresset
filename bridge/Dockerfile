FROM node:26-slim

# ffmpeg converts media; python3 with rlottie-python draws Discord's Lottie stickers (the wheel is built for glibc, which is why this image is Debian and not Alpine).
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg python3 python3-venv \
 && python3 -m venv /opt/lottie \
 && /opt/lottie/bin/pip install --no-cache-dir rlottie-python pillow \
 && rm -rf /var/lib/apt/lists/*

ENV LOTTIE_PYTHON=/opt/lottie/bin/python

WORKDIR /app

COPY package.json ./
RUN npm install --omit=dev

COPY src ./src
COPY tools ./tools

USER node

CMD ["node", "src/index.mjs"]
