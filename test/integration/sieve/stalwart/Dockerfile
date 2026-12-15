# Stalwart Mail Server with a declarative bootstrap for the Sieve integration
# tests (copied from the webmail's integration/stalwart).
#
# Extends the official image with stalwart-cli and an entrypoint that, on first
# container start, applies the bootstrap + account plans against the freshly
# started server. On subsequent starts the `.bootstrap-applied` marker short-
# circuits both phases and Stalwart boots straight into normal mode.
#
# stalwart-cli is COPYed in rather than downloaded during the build: the
# binary is fetched by ./prepare-stalwart-cli.sh, which ../run.sh runs first.

# The Stalwart release under test; ../run.sh passes STALWART_IMAGE through.
ARG STALWART_IMAGE=stalwartlabs/stalwart:v0.16
FROM ${STALWART_IMAGE}

USER root

# Host-prefetched stalwart-cli matching the build architecture.
COPY stalwart-cli /usr/local/bin/stalwart-cli

RUN mkdir -p /etc/stalwart-bootstrap
COPY plan-bootstrap.ndjson /etc/stalwart-bootstrap/plan-bootstrap.ndjson
COPY plan-accounts.ndjson.tpl /etc/stalwart-bootstrap/plan-accounts.ndjson.tpl
COPY entrypoint.sh /usr/local/bin/stalwart-bootstrap-entrypoint.sh
RUN chmod +x /usr/local/bin/stalwart-cli /usr/local/bin/stalwart-bootstrap-entrypoint.sh

USER stalwart

ENTRYPOINT ["/usr/local/bin/stalwart-bootstrap-entrypoint.sh"]
