#!/usr/bin/env bash
# A test authority and a certificate for mail.example.test, in mail/certs.
set -euo pipefail
cd "$(dirname "$0")/mail"
mkdir -p certs && cd certs
openssl req -x509 -newkey rsa:2048 -nodes -days 30 -subj "/CN=Setup test authority" -keyout ca.key -out ca.crt 2>/dev/null
openssl req -newkey rsa:2048 -nodes -subj "/CN=mail.example.test" -keyout mail.key -out mail.csr 2>/dev/null
openssl x509 -req -in mail.csr -CA ca.crt -CAkey ca.key -CAcreateserial -days 30 -out mail.crt \
  -extfile <(printf 'subjectAltName=DNS:mail.example.test') 2>/dev/null
# Read by other users in the containers; throwaway keys.
chmod 644 -- *
