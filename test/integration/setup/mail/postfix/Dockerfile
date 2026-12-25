FROM alpine:3.22
RUN apk add --no-cache postfix
COPY main.cf master.cf /etc/postfix/
CMD ["postfix", "start-fg"]
