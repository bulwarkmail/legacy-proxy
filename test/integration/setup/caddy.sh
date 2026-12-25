# The shipped Caddyfile, with certificates made on the spot.
{ printf '{\n\tlocal_certs\n\tskip_install_trust\n}\n'; cat /etc/caddy/Caddyfile; } >/tmp/Caddyfile
exec caddy run --config /tmp/Caddyfile --adapter caddyfile
