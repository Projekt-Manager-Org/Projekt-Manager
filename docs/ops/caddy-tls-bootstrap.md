# Caddy TLS Bootstrap

First-time Let's Encrypt certificate provisioning. Use this for new domains or new Cloudflare tokens to avoid burning LE production rate limits.

**When to use:** first-time domain setup, or after changing DNS provider / token / domain.
**When to skip:** established setup with a known-working config -- just deploy and Caddy uses LE production by default.

## Procedure

### 1. Edit Caddyfile -- point at LE staging

Add a `ca` line inside the `tls` block:

```caddyfile
{$DOMAIN:localhost} {
    tls {
        dns cloudflare {env.CLOUDFLARE_API_TOKEN}
        ca https://acme-staging-v02.api.letsencrypt.org/directory   # bootstrap only
    }
    # ...
}
```

### 2. Reload Caddy

On the VPS, as `deploy`:

```bash
docker exec -i projekt-manager-caddy-1 caddy reload --config - --adapter caddyfile </opt/projekt-manager/Caddyfile
```

Caddy's admin API (listens on `localhost:2019` inside the container) applies the new config — new CA directive, re-provision via the new issuer, no container restart. The file goes in over stdin: an editor or `git checkout` may replace it, and the container's bind mount shows the old one until it restarts. Prefer this over `docker compose up -d --force-recreate caddy`: compose re-parses `docker-compose.yml`, needs every secret in shell env and aborts with `CLOUDFLARE_API_TOKEN must be declared`.

### 3. Verify staging cert

```bash
# Watch logs for success
docker logs projekt-manager-caddy-1 --since 1m -f
# Look for: "certificate obtained successfully","issuer":"acme-staging-v02..."

# Test TLS from a WireGuard client (-k required for staging certs)
curl -vk --resolve "<domain>:443:10.213.17.1" "https://<domain>/api/health"

# Inspect cert issuer (should mention STAGING or Fake LE)
echo | openssl s_client -connect 10.213.17.1:443 -servername <domain> 2>/dev/null \
  | openssl x509 -noout -issuer -subject -dates
```

### 4. Switch to production

Remove the `ca https://acme-staging-v02...` line from the Caddyfile. The `tls` block should be:

```caddyfile
tls {
    dns cloudflare {env.CLOUDFLARE_API_TOKEN}
}
```

### 5. Reload Caddy again

```bash
docker exec -i projekt-manager-caddy-1 caddy reload --config - --adapter caddyfile </opt/projekt-manager/Caddyfile
```

### 6. Verify production cert

```bash
# Watch logs -- success line should show acme-v02 (no "staging")
docker logs projekt-manager-caddy-1 --since 1m -f

# Test WITHOUT -k (production cert validates against standard CA bundle)
curl -v --resolve "<domain>:443:10.213.17.1" "https://<domain>/api/health"
# Expect: 200 OK, clean TLS handshake, no warnings
```

## Config change reference

| Command                                                    | Behavior                                                                                                                                                 |
| ---------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `docker exec -i … caddy reload --config - …`, as in step 2 | **Canonical path.** Applies the file as it is on the host, re-provisioning certs as needed. No compose parse, no secrets required in shell env.          |
| `docker compose restart caddy`                             | SIGTERM only. `.env` changes **ignored** (compose file not re-parsed). Bind-mount changes ARE re-read on process restart, but `caddy reload` is cleaner. |
| `docker compose up -d --force-recreate caddy`              | Always recreates the container. Requires every secret in shell env; without them, hits `CLOUDFLARE_API_TOKEN must be declared`.                          |

## Force re-issuance

If a cert is broken or compromised (the scratch image has no `rm`, so the delete runs in a throwaway container on the `db` image with Caddy's volumes attached; the restart drops Caddy's in-memory cert cache, which a reload keeps):

```bash
img=$(docker inspect -f '{{.Image}}' projekt-manager-db-1)
docker run --rm --volumes-from projekt-manager-caddy-1 --entrypoint rm "$img" \
  -rf /data/caddy/certificates/acme-v02.api.letsencrypt.org-directory/<domain>

docker restart projekt-manager-caddy-1
```

**Beware rate limits** -- 5 failed validations per identifier per account per hour.

Do NOT delete the ACME account key (`/data/caddy/acme/<issuer>/users/default/`) -- Caddy registers a new account otherwise, consuming a rate-limit slot.

## Verify current cert

```bash
echo | openssl s_client -connect 10.213.17.1:443 -servername <domain> 2>/dev/null \
  | openssl x509 -noout -issuer -subject -dates
```

Production issuer: `C = US, O = Let's Encrypt, CN = E8` (or similar). Staging issuer mentions `STAGING` or `Fake`.
