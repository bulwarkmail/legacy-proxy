# legacy-proxy

Lets [Bulwark](https://bulwarkmail.org) work with a normal mail server. Bulwark speaks JMAP; the proxy answers it in JMAP and talks IMAP, SMTP, ManageSieve, CardDAV and CalDAV to the server you already have, such as Dovecot, mailcow or a hosting provider. Your mail stays where it is.

You get mail, folders, search, sending, filters, vacation replies, contacts and calendars, as far as the mail server offers them. Other JMAP clients should work too. If your mail server is Stalwart, you don't need the proxy.

## Install

You need Docker with Compose 2.24 or later. This starts Bulwark and the proxy behind one address:

```bash
mkdir bulwark && cd bulwark
curl -fsSL -o compose.yml https://raw.githubusercontent.com/bulwarkmail/legacy-proxy/main/compose.bulwark.yml
echo "DOMAIN=mail.example.com" > .env
docker compose up -d
docker compose logs legacy-proxy webmail
```

`DOMAIN` is a name that points to the server; the certificate comes from Let's Encrypt. To try it on your own computer, leave out the `echo` line and open `http://bulwark.localhost`.

Open `/proxy/` at that address, enter the setup code from the log and type an email address. The proxy suggests the settings of your mail server and tests them with a mailbox. Then open `/setup` for Bulwark itself.

For a Bulwark you already have, use [compose.prod.yml](compose.prod.yml), which starts the proxy alone. The [documentation](https://bulwarkmail.org/docs/imap-proxy) covers both, with reverse proxies and mail servers configured by file.

### Behind a reverse proxy

`compose.bulwark.yml` has this set. With `compose.prod.yml` or a setup of your own, set `TRUST_PROXY` in `.env` to the address or network the reverse proxy connects from, and have the reverse proxy send `X-Forwarded-For`:

```bash
# Reverse proxy on the same machine or in another container, on Docker's usual networks
TRUST_PROXY=172.16.0.0/12,192.168.0.0/16
```

Use these ranges only while the port is published on that machine alone, as in `compose.prod.yml`. Otherwise name the reverse proxy's own address.

Wrong passwords are counted per client address, and after 50 within 15 minutes new logins from that address have to wait. Without `TRUST_PROXY` all clients behind the reverse proxy count as one address, so one of them can put everyone on hold. The log warns once when that may be happening and names the address.

Every image carries a signed build provenance attestation: `gh attestation verify oci://ghcr.io/bulwarkmail/legacy-proxy:1 --owner bulwarkmail`.

## Limits

- An email is in one folder at a time, as on IMAP.
- IMAP reports new mail at once for the inbox only. Mail in other folders and folders made by other programs show within 30 seconds, on a server that takes long to list its folders later.
- Recurring events are passed on as rules.
- Calendars and address books can be shared on ownCloud and Nextcloud, with users and groups of the same server, for reading or for reading and writing; a calendar can't be shared for its free and busy times alone, nor to be shared on by others. A server says it shares that way with `oc-resource-sharing` in its `DAV` header, the first time someone lists their calendars or contacts, and the webmail offers sharing to those who sign in after that. "Sharing with other users" for a server overrules what it says (`"sharing": "owncloud"` or `"off"` under `caldav` and `carddav` in `providers.json`; `"auto"` is the other). The people to share with are those the server's own share dialog finds for the user. A share made elsewhere with a team or with someone on another server is not shown, and stays as it is. ownCloud finds nobody until two letters are typed unless `user.search_min_length` is 0, so there the webmail's list of people starts empty. No other server shares.
- Invitations, cancellations and answers are sent by the proxy, from the user's own address and with an English text, when the calendar server doesn't send them (Radicale, for one). A server that says it does (`calendar-auto-schedule` in its `DAV` header) is left to it. If yours sends without saying so, such as Radicale with its email hook, set "Who sends invitations" for its calendars to the calendar server; answers to invitations then still go out from the proxy, as such servers send none (`"invitations": "server"` under `caldav` in `providers.json`; `"proxy"` and `"auto"` are the others). An account can invite 1,000 people an hour, or as many as `MAX_INVITATIONS_PER_HOUR` says.
- A newer version of an invitation, and a guest's answer to your own meeting, are taken over from their mail when the webmail asks for it. The calendar server never sees that mail.
- Microsoft 365 and Outlook.com don't work, because they no longer accept passwords from mail programs.
- There is no third-party security audit.

[Supported features](https://bulwarkmail.org/docs/imap-proxy/reference) has the full list.

## More

- [Configuration](https://bulwarkmail.org/docs/imap-proxy/configuration): environment variables, `providers.json`, discovery, reverse proxy
- [Sign-in and security](https://bulwarkmail.org/docs/imap-proxy/security)
- [Gmail](https://bulwarkmail.org/docs/imap-proxy/gmail)
- [Upgrading](https://bulwarkmail.org/docs/imap-proxy/upgrading) and [release notes](https://github.com/bulwarkmail/legacy-proxy/releases)
- [Development](https://bulwarkmail.org/docs/imap-proxy/development)

## License

AGPL-3.0
