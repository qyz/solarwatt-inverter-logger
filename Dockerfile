FROM alpine:3.24

RUN apk add --no-cache nodejs npm

WORKDIR /app

COPY package.json package-lock.json ./
# modbus-serial's optional "serialport" dependency needs native compilation and
# is only used for RTU/serial connections; this script only uses Modbus TCP.
RUN npm ci --omit=optional

COPY main.js ./

CMD ["node", "main.js"]
