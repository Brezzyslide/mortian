# Deployment

Everything is in `infra/` (AWS CDK) and deploys from GitHub Actions. The only console work is the one-time setup below.

## What gets deployed (per environment)

| Stack | Contents |
| --- | --- |
| `network` | VPC over 2 AZs: public (NAT only), private (load balancer, API), isolated (database). Rejected-traffic flow logs |
| `core` | KMS key; contracts archive bucket with Object Lock (7-year compliance in production); customer documents bucket (encrypted, no lock, old versions expire after 30 days) |
| `data` | Postgres 16 on RDS: encrypted, private, TLS forced. Generated secrets for JWT, OTP pepper, field key, webhook secret |
| `app` | API on Fargate behind an **internal** load balancer; migrations on boot; CPU autoscaling; deployment rollback; daily arrears job at 00:05 Lagos; alert topic for job failures |
| `waf` (us-east-1) | WAF for CloudFront (AWS common rules, except the 8 KB body-size rule, which only counts: the API enforces body size per route): 100 requests / 5 min per IP on `/v1/auth/*` and on `/v1/sign/*`, 2,000 / 5 min overall, AWS IP-reputation, known-bad-inputs and common rule sets |
| `edge` | CloudFront: API via a private VPC origin (no caching) the customer app at `/app/`, the staff console at `/console/` and the signing page at `/sign/` from a private bucket, HTTPS only |

The API has no public IP or listener. Its only way in is CloudFront → VPC origin → internal load balancer, and the load balancer accepts only CloudFront's origin-facing addresses.

| | Staging | Production |
| --- | --- | --- |
| Database | t4g.micro, single AZ, 7-day backups | t4g.small, multi-AZ, 30-day backups, deletion protection |
| API | 1 task (0.25 vCPU, 512 MB), up to 2 | 2 tasks (0.5 vCPU, 1 GB), up to 6 |
| NAT gateways | 1 | 2 |
| Address | default `*.cloudfront.net` | **your domain required** (TLS 1.2+) |
| Deploys | automatically after CI passes on `main` | by hand, with approval |

Staging cost: roughly US$100–150 a month in Cape Town, mostly the NAT gateway, load balancer and database. Confirm with the AWS pricing calculator before relying on this.

## AWS account (as set up, 10 Dec 2026)

The account was created with AWS's newer sign-up ("projects", owned by an AWS Builder ID) and then moved to **advanced features**, so it is a normal AWS Organization:

| Account | ID | Used for |
| --- | --- | --- |
| Mortian Management Account | 137038830055 | Billing, organization policies, budget. Nothing deployed here. |
| New Project (workload) | 565420068077 | Staging. Everything in `infra/` deploys here. |
| Mortian Identity Delegated Admin | 149935825292 | Created by AWS for IAM Identity Center. Leave alone. |

- **Sign-in:** the Builder ID `aws@mortian.com.ng`, with MFA, at https://settings.aws.com → Projects → open an account's console. The project accounts have no root user.
- **Region guardrail:** the SCP `AdvancedModeRegionRestrictionSecurityControlPolicy` (on the organization root) denies every Region except `af-south-1`, `us-east-1`, `eu-north-1` and `us-west-2`. Adding a Region means editing its `RegionFloor` statement from the management account.
- **Cape Town** is enabled for the workload account (an opt-in Region), and added to the console's visible Regions.
- **Budget:** `mortian-monthly`, US$200 a month across the organization, emails `aws@mortian.com.ng` at 50%, 80% and 100% of actual spend and when the forecast passes 100%. Alerts only: nothing is paused. (Hard spend limits do not exist after advanced features are activated.)
- **Production** should go in its own new member account before launch, not in the staging account.

## One-time setup (founder, about 20 minutes)

Done for the workload account on 10 Dec 2026 (steps 1–2). Repeat for a new account.

1. **Enable Cape Town** for the account (opt-in Region), from the management account's CloudShell: `aws account enable-region --account-id <id> --region-name af-south-1`.
2. **Open CloudShell** in af-south-1 *in the workload account* and run (home is only 1 GB, so build in `/tmp`; CloudShell has no corepack):
   ```sh
   cd /tmp && git clone https://github.com/Brezzyslide/mortian && cd mortian
   npm i -g pnpm@10.28.0 --prefix ~/.pnpm-cli && export PATH=~/.pnpm-cli/bin:$PATH
   pnpm install --frozen-lockfile --store-dir /tmp/pnpm-store && pnpm build
   cd infra
   ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
   npx cdk bootstrap aws://$ACCOUNT/af-south-1 aws://$ACCOUNT/us-east-1
   npx cdk deploy project-name-ci
   ```
   us-east-1 is needed because CloudFront's WAF must live there.
3. **GitHub → repo Settings → Environments:** create `staging`, and `production` with yourself as required reviewer.
4. **GitHub → Settings → Secrets and variables → Actions → Variables:**
   - `AWS_DEPLOY_ROLE_ARN` = the `DeployRoleArn` output from step 2 (workload account: `arn:aws:iam::565420068077:role/project-name-ci-github-deploy`)
   - `AWS_REGION` = `af-south-1`
   - `ALERT_EMAIL` = where job-failure alerts go (`aws@mortian.com.ng`; confirm the subscription email AWS sends)
5. Push to `main` or run **Deploy** by hand. The job prints the API and console URLs.
6. Until the domain is set up (see [Domain](#domain)), set the variable `STAGING_PUBLIC_BASE_URL` to the printed API URL (e.g. `https://d123.cloudfront.net`) and deploy again. Contract signing links are built from it; until it is set, issuing a contract returns "not configured".

## First admin

After the first staging deploy, run the create-admin command once as a one-off task. Cluster, task definition, subnet and security group names are in the `app` stack outputs and console:

```sh
aws ecs run-task --cluster <ClusterName> --launch-type FARGATE \
  --task-definition <DailyJobTask family> \
  --network-configuration "awsvpcConfiguration={subnets=[<private subnet>],securityGroups=[<AppSg>]}" \
  --overrides '{"containerOverrides":[{"name":"job","command":["node","dist/cli/create-admin.js"],
    "environment":[{"name":"ADMIN_EMAIL","value":"you@company.com"},{"name":"ADMIN_NAME","value":"Your Name"},
                   {"name":"ADMIN_PASSWORD","value":"<at least 12 characters>"}]}]}'
```

Task overrides are visible to anyone in the account who can describe ECS tasks; today that is only you. Then open the console URL from the deploy output, sign in and scan the QR code into an authenticator app. Invite everyone else from console → Staff.

### Locked out of the console

If another super admin can sign in, they use console → Staff → **Reset access**. If none can (the only super admin forgot their password or lost their authenticator), run the same one-off task with `dist/cli/reset-staff-access.js`, `ADMIN_EMAIL` (the account) and `ADMIN_PASSWORD` (the new password, at least 12 characters). It sets the password, clears the authenticator, unlocks the account and signs it out everywhere. Sign in and scan the new QR code. Passwords are stored only as scrypt hashes: no one can read the old one, from the database or anywhere else.

## Domain

Mortian is the business, and each product lives on a subdomain of `mortian.com.ng`. The marketing domains only redirect to the product. All of it is in `infra/lib/domain-stacks.ts`.

| Address | What |
| --- | --- |
| `staging.ownam.mortian.com.ng` | staging: app, console, API |
| `ownam.mortian.com.ng` | production |
| `youownam.com`, `youownam.com.ng` (and `www.`) | 301 to `https://ownam.mortian.com.ng/app/` |

Setting it up takes three steps, because certificates can only be issued after the registrar points at AWS:

1. **Zones.** The next staging deploy creates the Route 53 zones (`project-name-dns`, in us-east-1) and prints `NameServers` for each domain (also in the stack's Outputs in the AWS console).
2. **Registrar.** For each domain, set its name servers at the registrar to the four printed values. Nothing else goes at the registrar: all DNS records live in Route 53, in code. Check that it has taken with `dig NS mortian.com.ng +short` (minutes to a few hours).
3. **Switch on.** In GitHub → Variables, set `DOMAIN_DELEGATED` = `true` (and `REDIRECTS_DELEGATED` = `true` once the `youownam` domains are delegated too), then deploy. This adds:
   - the certificates (DNS-validated)
   - the address records
   - the redirects
   - `https://staging.ownam.mortian.com.ng` as staging's public address, which drives contract links, Paystack's return link and receipt addresses.

   After this, `STAGING_PUBLIC_BASE_URL` is ignored and can be deleted.

Then:

- **Add the addresses to the Google Maps key's website restrictions:**
  - `https://staging.ownam.mortian.com.ng/*`
  - `https://ownam.mortian.com.ng/*`
  - `https://localhost/*` and `capacitor://localhost/*` (the phone apps)
- **Set Paystack's webhook URL** to `https://<host>/v1/webhooks/paystack`.
- **Build the phone apps** with `MOBILE_API_ORIGIN=https://ownam.mortian.com.ng` (the staging host for test builds).

### Email (Google Workspace)

Company email on `mortian.com.ng` is Google Workspace. Its DNS records are in the same zone, in code (`MAIL` in `infra/lib/domain-stacks.ts`), so they go live the moment the registrar points at Route 53 — no records are added at the registrar:

| Name | Type | Value |
| --- | --- | --- |
| `mortian.com.ng` | TXT | `google-site-verification=…` (domain ownership) and `v=spf1 include:_spf.google.com ~all` |
| `mortian.com.ng` | MX | `1 smtp.google.com` |
| `_dmarc.mortian.com.ng` | TXT | `v=DMARC1; p=none; rua=mailto:dmarc@mortian.com.ng` |
| `google._domainkey.mortian.com.ng` | TXT | DKIM public key (`v=DKIM1; k=rsa; p=…`) |

**Current state (10 Dec 2026):** the domain is still on WhoGoHost's name servers, and the same records are live there: domain verified, Gmail active, DKIM authenticating, aliases `aws@`, `support@`, `hello@`, `dmarc@` on the admin user. Moving to Route 53 keeps mail working because the zone here has the same values. Before setting the name servers, check the DKIM key in Workspace (Apps → Gmail → Authenticate email) still matches `MAIL.dkim`.

Later: once DMARC reports show only Google sending for the domain, raise DMARC to `p=quarantine`.

The `youownam` domains send no mail and say so (null MX, `v=spf1 -all`, DMARC `p=reject`), so nobody can send mail that passes as them.

The zones are kept if their stack is ever deleted: a new zone would get new name servers and leave the registrar pointing at nothing.

## Production

Production stacks exist once `DOMAIN_DELEGATED` is `true` (they need their address and certificate). Run **Deploy** with target `production` and approve it. The DNS record and certificate are created with it.

The API refuses to start in production while SMS or collections are still sandbox, so production cannot go live until those providers are chosen.

## Not yet in infrastructure

- Database secret rotation. Not enabled yet, because the API reads credentials at start-up; it will be added with a reload-on-rotation path. The field-encryption key must **never** be rotated without re-encrypting TOTP secrets.

## Maps key

Set the repository variable `GOOGLE_MAPS_KEY` (Settings → Secrets and variables → Actions → Variables) to the browser key. It is built into the customer app, so it is public by design: restrict it in Google Cloud to the staging and production addresses (`https://<domain>/*`) and to Maps JavaScript, Places (New) and Geocoding, with daily quotas. Without it the customer app works without the map.

The bare domain (`/`) redirects to `/app/` with a CloudFront Function (`RootRedirect`) on the default behaviour; every other path reaches the API unchanged.
