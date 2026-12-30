# Self-hosting Supabase on Oracle Cloud (Always Free)

This guide takes you from a new Oracle Cloud account to one or more
self-hosted Supabase projects running in Docker on a free ARM server,
with HTTPS, backups, and the Fgito WACRM app pointed at it.

There are two ways to install Supabase. Pick one before step 6:

- **Path A: Coolify (recommended for more than one Supabase project).**
  Coolify is a free, self-hosted web panel. It deploys Supabase in one
  click, keeps each project's containers apart, and sets up domains and
  HTTPS for you.
- **Path B: plain Docker Compose (one project, full control).** This
  uses Supabase's official self-hosting setup. You handle HTTPS
  yourself with Caddy.

Don't mix the two on one server. Both use port 8000 by default.

> **Check the numbers before you rely on them.** Oracle changes its
> free tier without much notice. In 2026 several reports said the free
> ARM allowance was halved, from 4 CPUs / 24 GB RAM to 2 CPUs / 12 GB.
> This guide assumes **2 CPUs / 12 GB**. Check the current limits on
> Oracle's [Always Free resources](https://docs.oracle.com/en-us/iaas/Content/FreeTier/resourceref.htm)
> page when you sign up.

---

## 0. What you get, and what fits

| Always Free resource | Amount |
| --- | --- |
| ARM (Ampere A1) server | about 2 CPUs and 12 GB RAM in total (can be split across several servers) |
| Small AMD servers | 2, each with 1 GB RAM (too small for Supabase) |
| Disk (block and boot volumes) | 200 GB in total |
| Outbound data | 10 TB a month |

**How many Supabase projects fit.** Each self-hosted Supabase project
is a full set of about 12 containers. It uses about 1–2 GB of RAM when
it's quiet, and Supabase recommends 4 GB or more under load. On 12 GB:

- 1 project: comfortable.
- 2 projects: fine for development and light use.
- 3 projects: only if they're very light, with per-container memory
  limits.

**The catches:**

1. **Getting a server can be hard.** Popular regions often report
   "Out of capacity" for ARM servers (step 3 covers this).
2. **Idle servers get reclaimed.** Oracle can take back an Always Free
   server if, over 7 days, its CPU, network and memory use all stay
   low (under about 20%). Step 11 covers how to avoid this.
3. **Your home region is permanent.** Free resources exist only in the
   region you choose when you sign up.

---

## 1. Create the Oracle Cloud account

1. Go to <https://www.oracle.com/cloud/free/> and click
   **Start for free**.
2. Enter your email address, country and a name for your cloud account.
   The account name becomes part of your sign-in URL, so keep it short.
3. **Choose your home region carefully. You can't change it later.**
   - Pick a region close to your users. Lower latency to your app
     matters more than anything else here.
   - If your first choice is a very popular region, consider a less
     busy one nearby. It's often easier to get ARM capacity there.
4. Add a credit or debit card. It's only used to verify your identity.
   Oracle may place a small temporary hold. Prepaid and virtual cards
   are often rejected.
5. Wait for the "account is ready" email. This can take a few minutes,
   or occasionally up to a day.
6. Sign in at <https://cloud.oracle.com> and **turn on multi-factor
   authentication** straight away (Profile → Security).

New accounts start with a 30-day free trial with some credits. When the
trial ends, the account becomes Always Free, and anything marked
**Always Free eligible** keeps running.

### Set a budget alert (do this now)

**Billing & Cost Management → Budgets → Create budget**

- Amount: `1` (in your billing currency).
- Alert: 1% of actual spend, sent to your email.

If anything ever starts costing money, you'll know within a day.

---

## 2. Create the network

1. Open **Networking → Virtual cloud networks → Start VCN Wizard**.
2. Choose **Create VCN with Internet Connectivity** and accept the
   defaults. You get a public subnet, an internet gateway and route
   tables.
3. Open the new VCN, then **Security Lists → Default Security List for
   …**, and add these **ingress rules** (Source CIDR `0.0.0.0/0`,
   protocol TCP):

   | Port | Why | Needed for |
   | --- | --- | --- |
   | 22 | SSH | both paths (already there by default) |
   | 80 | HTTP, and getting HTTPS certificates | both paths |
   | 443 | HTTPS | both paths |
   | 8000 | Coolify panel (first sign-in only; close it once you have a domain) | Path A |
   | 6001, 6002 | Coolify's live updates and terminal | Path A |

   **Don't open 5432, 6543, 3000 or 8443 to the internet.** Those are
   Postgres and internal service ports. Reach them over an SSH tunnel
   (step 10).

   **Tighten SSH if you can:** set port 22's source to your own IP
   (`<your-ip>/32`) instead of `0.0.0.0/0`.

---

## 3. Create the ARM server

1. Open **Compute → Instances → Create instance**.
2. **Name:** for example, `supabase-host`.
3. **Image:** click **Change image** and choose **Canonical Ubuntu
   24.04**. When an ARM shape is selected, Oracle picks the ARM
   (aarch64) build automatically.
4. **Shape:** click **Change shape**, choose **Ampere**, then
   **VM.Standard.A1.Flex**, and set **2 OCPUs** and **12 GB** memory.
   (Or the current free maximum. Check the "Always Free eligible"
   label.)
5. **Networking:** select the VCN and public subnet from step 2, and
   make sure **Assign a public IPv4 address** is on.
6. **SSH keys:** choose **Generate a key pair for me** and **download
   both keys**, or paste your own public key. Oracle doesn't keep the
   private key for you. If you lose it, you lose SSH access.
7. **Boot volume:** turn on **Specify a custom boot volume size** and
   set **100 GB**. Docker images and Postgres data fill the default
   size quickly. This stays within the 200 GB free total.
8. Click **Create**.

### If you get "Out of capacity"

This is common with ARM servers. In order of what to try:

1. Change the **Availability domain** (AD-1, AD-2, AD-3) in the
   placement section and try again.
2. Try a smaller shape (1 CPU / 6 GB), then resize it once it exists:
   **Instance → Edit → Shape**.
3. Try again at a different time of day. Capacity frees up when other
   people delete servers.
4. Upgrade the account to **Pay As You Go** (step 11). PAYG accounts
   are reportedly given ARM capacity more readily, and Always Free
   resources stay free on PAYG.

### Save the public IP

Once the server is **Running**, copy its **Public IP address** from the
instance page. This guide calls it `<SERVER_IP>`. It stays the same
across stops and restarts. You only lose it if you terminate the server
or remove the IP.

---

## 4. Connect and prepare the server

From your computer (PowerShell, Git Bash, macOS or Linux):

```bash
# Windows OpenSSH also needs the key file restricted to your user.
ssh -i path/to/ssh-key.key ubuntu@<SERVER_IP>
```

On the server:

```bash
# 1. Updates
sudo apt update && sudo apt -y full-upgrade
sudo apt -y install curl git ufw fail2ban unattended-upgrades
sudo dpkg-reconfigure -plow unattended-upgrades   # choose "Yes"

# 2. Swap (a safety buffer when RAM is tight; 4 GB)
sudo fallocate -l 4G /swapfile
sudo chmod 600 /swapfile
sudo mkswap /swapfile && sudo swapon /swapfile
echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
echo 'vm.swappiness=10' | sudo tee /etc/sysctl.d/99-swap.conf
sudo sysctl --system

# 3. Time zone (optional)
sudo timedatectl set-timezone UTC
```

### Open ports in the server's own firewall (an Oracle-specific gotcha)

Oracle's Ubuntu images come with **their own iptables rules** that
block everything except SSH, **in addition to** the Security List.
Opening a port in the Oracle console alone isn't enough.

```bash
# Allow HTTP/HTTPS (and the Coolify ports if you use Path A),
# placed before Oracle's REJECT rule:
for p in 80 443; do
  sudo iptables -I INPUT 5 -m state --state NEW -p tcp --dport $p -j ACCEPT
done
# Path A only:
for p in 8000 6001 6002; do
  sudo iptables -I INPUT 5 -m state --state NEW -p tcp --dport $p -j ACCEPT
done

sudo netfilter-persistent save      # keep the rules after a reboot
sudo iptables -L INPUT -n --line-numbers   # ACCEPT lines must sit above the REJECT line
```

> **Don't also turn on `ufw`** with these rules. It's easy to lock
> yourself out. Use the Security List and the iptables rules above.
>
> **Docker bypasses the INPUT chain** for ports it publishes. A
> container started with `-p 5432:5432` is reachable from the internet
> if the Security List allows that port. That's why the Security List
> in step 2 only allows 22, 80 and 443 (plus Coolify's ports). Treat
> the Security List as your real firewall.

### Install Docker (Path B only; Coolify installs it for you)

```bash
curl -fsSL https://get.docker.com | sudo sh
sudo usermod -aG docker ubuntu
exit   # then SSH in again so the group change takes effect
docker run --rm hello-world
```

---

## 5. Point a domain at the server

HTTPS needs a domain name.

- **You own a domain:** add DNS **A records** pointing at
  `<SERVER_IP>`, for example:
  - `panel.example.com` (Coolify panel, Path A)
  - `db1.example.com`, `db2.example.com` (one per Supabase project)
- **No domain yet (free options):**
  - Coolify gives every service a free `*.sslip.io` address
    automatically. Fine for testing.
  - [DuckDNS](https://www.duckdns.org/) gives you free
    `yourname.duckdns.org` subdomains.

Check it before continuing: `ping db1.example.com` should show
`<SERVER_IP>`.

---

## 6A. Path A: Coolify (multiple Supabase projects)

### Install Coolify

```bash
curl -fsSL https://cdn.coollabs.io/coolify/install.sh | sudo bash
```

When it finishes, open `http://<SERVER_IP>:8000`, **create the admin
account straight away** (whoever opens it first becomes the admin), and
let Coolify set up **localhost** as its server.

Coolify's own requirements are about 2 CPUs and 2 GB RAM, which leaves
roughly 10 GB for Supabase.

### Put the panel behind HTTPS

1. **Settings → General → Instance's domain:** `https://panel.example.com`.
2. Save, and open the panel at that address.
3. Remove port 8000 from the Oracle Security List and the iptables
   rules.

### Deploy a Supabase project

1. **Projects → + Add → name it** (for example `Fgito WACRM`).
2. **+ New resource → Services → search "Supabase" → select it.**
3. **Domains:** set the Supabase Kong (API) service to
   `https://db1.example.com`. Coolify gets the HTTPS certificate.
4. **Environment variables:** Coolify generates the secrets (Postgres
   password, JWT secret, anon and service-role keys, Studio password).
   **Copy them into a password manager.**
5. Click **Deploy** and wait until every container is healthy.
6. Open `https://db1.example.com`. Studio asks for the generated
   username and password (`SERVICE_USER_ADMIN` and
   `SERVICE_PASSWORD_ADMIN`).

**For a second project,** repeat with a new resource (or a new
project) and a new domain (`db2.example.com`). Coolify gives each set
of containers unique names and networks, so they don't clash.

### Cap memory per project

Without limits, all containers share the 12 GB with no cap, and one
busy project can starve the others. In each Supabase resource, open
**Edit Compose File** and add limits to the heaviest services. For
example:

```yaml
  supabase-db:
    mem_limit: 2g
  supabase-analytics:
    mem_limit: 512m
```

Then redeploy. Check actual use with `docker stats --no-stream`.

---

## 6B. Path B: plain Docker Compose (one project)

### Get Supabase's official setup

```bash
sudo mkdir -p /opt/supabase && sudo chown ubuntu:ubuntu /opt/supabase
cd /opt
git clone --depth 1 https://github.com/supabase/supabase supabase-src
cp -rf supabase-src/docker/* /opt/supabase/
cp supabase-src/docker/.env.example /opt/supabase/.env
cd /opt/supabase
```

### Set the secrets (required; the example values are public)

Edit `/opt/supabase/.env`. At minimum, change:

| Variable | What to set |
| --- | --- |
| `POSTGRES_PASSWORD` | a long random password (letters and numbers only avoids URL-escaping problems) |
| `JWT_SECRET` | 40 or more random characters |
| `ANON_KEY`, `SERVICE_ROLE_KEY` | JWTs signed with **your** `JWT_SECRET` (see below) |
| `DASHBOARD_USERNAME`, `DASHBOARD_PASSWORD` | the Studio sign-in |
| `SECRET_KEY_BASE` | 64 random characters |
| `VAULT_ENC_KEY` | exactly 32 random characters |
| `PG_META_CRYPTO_KEY` | 32 or more random characters |
| `POOLER_TENANT_ID` | a short name, for example `Fgito WACRM` |
| `SITE_URL` | your app's URL, for example `https://app.example.com` |
| `API_EXTERNAL_URL`, `SUPABASE_PUBLIC_URL` | `https://db1.example.com` |

Generate random values with `openssl rand -hex 32`. For
`ANON_KEY` and `SERVICE_ROLE_KEY`:

- If your checkout has `utils/generate-keys.sh`, run
  `sh utils/generate-keys.sh`. It writes new keys into `.env`.
- Otherwise use the key generator in Supabase's
  [self-hosting guide](https://supabase.com/docs/guides/self-hosting/docker),
  and paste in your `JWT_SECRET`.

Don't keep the secrets anywhere else on the server, and never commit
`.env`.

### Start it

```bash
docker compose pull
docker compose up -d
docker compose ps          # wait until everything is healthy
```

Supabase publishes multi-architecture images, so the same compose file
works on ARM.

### HTTPS with Caddy

The Kong API gateway listens on port 8000. Port 8000 isn't open in the
Security List, so it's private. Put Caddy in front of it:

```bash
sudo apt -y install caddy
sudo tee /etc/caddy/Caddyfile >/dev/null <<'EOF'
db1.example.com {
    reverse_proxy localhost:8000
}
EOF
sudo systemctl reload caddy
```

Caddy gets and renews the HTTPS certificate automatically. Open
`https://db1.example.com` and sign in with the dashboard username and
password.

### Running a second project with Path B (not recommended)

Supabase's compose file sets fixed `container_name:` values
(`supabase-db`, `supabase-kong` and so on), so a second copy clashes
with the first. You'd have to copy the folder, rename every
`container_name`, change the host ports (`KONG_HTTP_PORT`,
`KONG_HTTPS_PORT`, `POSTGRES_PORT`, `POOLER_PROXY_PORT_TRANSACTION`)
and add a second Caddy entry. **Coolify (Path A) does all of this for
you.** Use it if you need more than one project.

---

## 7. Lock down Supabase

- **Studio is public** at the API domain, protected only by the
  dashboard password. Use a strong one. For extra safety, restrict
  Studio to your IP in Caddy, or reach it only through an SSH tunnel.
- **Never expose the service-role key** to a browser. It bypasses
  Row Level Security.
- **Email sign-ins:** self-hosted Auth needs real SMTP settings
  (`SMTP_HOST`, `SMTP_USER`, `SMTP_PASS`, `SMTP_ADMIN_EMAIL`) for
  confirmation and password-reset emails. Without them, emails only
  reach the built-in Inbucket/Mailpit test inbox.
- **Updates:** about once a month, pull newer images and restart:
  - Path B: `git -C /opt/supabase-src pull`, compare
    `docker/docker-compose.yml` with yours, then
    `docker compose pull && docker compose up -d`.
  - Path A: Coolify shows when an update is available.
  - **Take a backup first** (step 8).

---

## 8. Backups

Free tier backups don't happen on their own. Set up both of these.

### Daily database dump (on the server)

```bash
sudo mkdir -p /opt/backups && sudo chown ubuntu:ubuntu /opt/backups
cat > /opt/backups/backup.sh <<'EOF'
#!/bin/sh
set -e
STAMP=$(date +%F)
# Path B container name; for Coolify, find it with: docker ps --format '{{.Names}}' | grep db
DB=supabase-db
docker exec "$DB" pg_dumpall -U postgres | gzip > /opt/backups/supabase-$STAMP.sql.gz
find /opt/backups -name 'supabase-*.sql.gz' -mtime +7 -delete
EOF
chmod +x /opt/backups/backup.sh
( crontab -l 2>/dev/null; echo "15 3 * * * /opt/backups/backup.sh" ) | crontab -
```

Run it once by hand and check that the file isn't empty.

### Copy backups off the server

A backup on the same disk doesn't help if the server is reclaimed or
damaged. Choose one:

- **OCI Object Storage.** Always Free includes a small amount (about
  20 GB). Create a bucket and copy files there with the
  [OCI CLI](https://docs.oracle.com/en-us/iaas/Content/API/SDKDocs/cliinstall.htm)
  or `rclone`.
- **Download them to your own computer** now and then:
  `scp -i key ubuntu@<SERVER_IP>:/opt/backups/*.gz .`

### Boot volume backups

**Storage → Boot volumes → your volume → Boot volume backups → Create.**
Always Free includes a small number of volume backups. Take one before
any big upgrade.

---

## 9. Monitoring

```bash
docker stats --no-stream            # memory and CPU per container
free -h                             # RAM and swap
df -h /                             # disk space
docker compose logs -f --tail=100   # Path B logs
```

Coolify has a built-in dashboard and can send alerts by email,
Discord, Telegram and others (**Notifications**).

For a free uptime check, point [UptimeRobot](https://uptimerobot.com/)
or a similar service at `https://db1.example.com/rest/v1/` (any
response other than "connection refused" means the API is up).

---

## 10. Connect Fgito WACRM to the self-hosted Supabase

### App environment variables

In `.env.local` (local development) or wherever you deploy the app:

```env
NEXT_PUBLIC_SUPABASE_URL=https://db1.example.com
NEXT_PUBLIC_SUPABASE_ANON_KEY=<ANON_KEY from step 6>
SUPABASE_SERVICE_ROLE_KEY=<SERVICE_ROLE_KEY from step 6>
```

`NEXT_PUBLIC_*` values are built into the client bundle, so rebuild the
app after changing them (see [docker.md](docker.md)).

### Apply this repo's migrations

Postgres isn't exposed to the internet, so open an SSH tunnel first.
In one terminal:

```bash
ssh -i path/to/ssh-key.key -N -L 54322:localhost:5432 ubuntu@<SERVER_IP>
```

In another terminal, from the repo root:

```bash
npx supabase db push --db-url "postgresql://postgres.<POOLER_TENANT_ID>:<POSTGRES_PASSWORD>@localhost:54322/postgres"
```

- On Path B, port 5432 on the server is the Supavisor pooler, which
  expects the username `postgres.<POOLER_TENANT_ID>`.
- On Coolify, find the Postgres port and username in the Supabase
  resource's settings, and adjust the tunnel to match.

### Auth redirect URLs

Set `SITE_URL` (and `ADDITIONAL_REDIRECT_URLS` if you need more than
one) to your app's real URLs. Otherwise sign-in and magic-link emails
send people to the wrong place.

---

## 11. Keep it free and keep it running

- **Only create resources marked "Always Free eligible".** Paid shapes,
  load balancers above the free one, or extra block volumes over
  200 GB will be charged once the trial ends.
- **Idle reclamation.** Always Free servers can be reclaimed after
  7 days of low CPU, network and memory use. A quiet Supabase project
  can count as idle. Your options:
  1. **Upgrade to Pay As You Go** (**Billing → Upgrade and manage
     payment**). You keep everything that's Always Free at no cost,
     and Oracle says PAYG servers aren't reclaimed for being idle. With
     the budget alert from step 1 in place, this is the safest choice.
  2. Use the server regularly, so it isn't idle.
  
  Don't rely on "fake load" scripts. They can go against Oracle's
  terms and still might not stop a reclaim.
- **Keep backups off the server** (step 8), whatever you choose.

---

## Troubleshooting

| Problem | Likely cause and fix |
| --- | --- |
| "Out of capacity" when creating the server | See step 3: try another availability domain, a smaller shape, another time of day, or upgrade to PAYG. |
| A website or port doesn't open even though the Security List allows it | Oracle's iptables rules on the server (step 4). Check `sudo iptables -L INPUT -n --line-numbers`. |
| HTTPS certificate fails | DNS doesn't point at the server yet, or port 80 is blocked in the Security List or iptables. |
| Containers restart in a loop, or the server becomes very slow | Not enough RAM. Check `docker stats` and `free -h`. Add memory limits, stop unused projects, or remove the analytics/vector services if you don't need logs. |
| Studio asks for a password you don't know | Path B: `DASHBOARD_USERNAME` and `DASHBOARD_PASSWORD` in `/opt/supabase/.env`. Coolify: the resource's environment variables. |
| The app gets `401` or `JWT invalid` | `ANON_KEY` and `SERVICE_ROLE_KEY` weren't signed with the current `JWT_SECRET`. Regenerate them, then restart with `docker compose up -d`. |
| Auth emails don't arrive | SMTP isn't set up (step 7). They're going to the built-in test inbox. |
| Lost the SSH key | Oracle console → instance → **Console connection**, or attach the boot volume to a new server and add a key. Prevention: keep two copies of the key. |

---

## Quick checklist

- [ ] Account created, home region chosen, MFA on
- [ ] Budget alert at 1 set
- [ ] VCN with ports 22/80/443 open (and 8000/6001/6002 for Coolify setup)
- [ ] A1 Flex server (2 CPUs / 12 GB, 100 GB boot volume) running, key saved twice
- [ ] Updates, swap, and the server's iptables rules done
- [ ] DNS pointing at the server
- [ ] Supabase deployed (Coolify or Compose) with **new** secrets
- [ ] HTTPS working at `https://db1.example.com`
- [ ] Daily backups, copied off the server
- [ ] Fgito WACRM env vars set, migrations applied
- [ ] Decided how to handle idle reclamation (PAYG upgrade recommended)
