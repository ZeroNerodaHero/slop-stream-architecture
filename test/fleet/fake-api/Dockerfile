FROM alpine:3.20
RUN apk add --no-cache bash busybox-extras && mkdir -p /www && printf '{"ok":true,"build":"t1"}' > /www/health
COPY entry.sh /entry.sh
ENTRYPOINT ["/bin/sh", "/entry.sh"]
