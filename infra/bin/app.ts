import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { App } from 'aws-cdk-lib';
import { AppStack } from '../lib/app-stack.js';
import { CiStack } from '../lib/ci-stack.js';
import { CoreStack } from '../lib/core-stack.js';
import { CertStack, DOMAIN, DnsStack, RecordsStack, RedirectStack } from '../lib/domain-stacks.js';
import { DataStack } from '../lib/data-stack.js';
import { EdgeStack } from '../lib/edge-stack.js';
import { NetworkStack } from '../lib/network-stack.js';
import { STAGES } from '../lib/stage.js';
import { WafStack } from '../lib/waf-stack.js';

const app = new App();
const appsDir = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..', 'apps');
const webApps = [
  { prefix: 'app' as const, distPath: join(appsDir, 'web', 'dist') },
  { prefix: 'console' as const, distPath: join(appsDir, 'console', 'dist') },
  { prefix: 'sign' as const, distPath: join(appsDir, 'sign', 'dist') },
];

const slug: string = app.node.tryGetContext('projectSlug');
const githubRepo: string = app.node.tryGetContext('githubRepo');
const githubRepoIds: { owner: string; repo: string } | undefined = app.node.tryGetContext('githubRepoIds');
const region: string = app.node.tryGetContext('region');
const alertEmail: string | undefined = app.node.tryGetContext('alertEmail') || undefined;
// Set after the first deploy (the CloudFront URL, or the domain): -c stagingPublicBaseUrl=https://xyz.cloudfront.net
const stagingPublicBaseUrl: string | undefined = app.node.tryGetContext('stagingPublicBaseUrl') || undefined;
// Set by the deploy workflow: settings the API would refuse at start fail the deploy instead of only warning.
const deploying = app.node.tryGetContext('deploying') === 'true' || app.node.tryGetContext('deploying') === true;
// The domain (docs/deploy.md, "Domain"): the DNS zones deploy first; once the registrar points at
// them, -c domainDelegated=true adds certificates and the addresses (and makes production possible),
// and -c redirectsDelegated=true adds the marketing-domain redirects.
const domainDelegated = app.node.tryGetContext('domainDelegated') === 'true' || app.node.tryGetContext('domainDelegated') === true;
const redirectsDelegated = app.node.tryGetContext('redirectsDelegated') === 'true' || app.node.tryGetContext('redirectsDelegated') === true;
const account = process.env.CDK_DEFAULT_ACCOUNT;
const env = account ? { account, region } : { region };
const usEast1 = account ? { account, region: 'us-east-1' } : { region: 'us-east-1' };

// One-time: lets GitHub Actions deploy via OIDC. Deployed manually once by the founder.
new CiStack(app, `${slug}-ci`, { env, githubRepo, githubRepoIds });

const dns = new DnsStack(app, `${slug}-dns`, { env: usEast1 });
if (redirectsDelegated) {
  new RedirectStack(app, `${slug}-redirects`, { env: usEast1, zones: dns.redirectZones, to: `https://${DOMAIN.hosts.prod}/app/` });
}

// Production needs its own address and certificate, so it exists only once the domain is delegated.
const stages = domainDelegated ? [STAGES.staging, STAGES.prod] : [STAGES.staging];

for (const settings of stages) {
  const p = `${slug}-${settings.stage}`;
  const host = DOMAIN.hosts[settings.stage];
  const cert = domainDelegated ? new CertStack(app, `${p}-cert`, { env: usEast1, crossRegionReferences: true, zone: dns.zone, host }) : undefined;
  const domain = cert ? { name: host, certificateArn: cert.certificate.certificateArn } : undefined;
  const network = new NetworkStack(app, `${p}-network`, { env, settings });
  const core = new CoreStack(app, `${p}-core`, { env, stage: settings.stage, slug });
  const data = new DataStack(app, `${p}-data`, {
    env,
    settings,
    vpc: network.vpc,
    dbSg: network.dbSg,
    dataKey: core.dataKey,
  });
  const api = new AppStack(app, `${p}-app`, {
    env,
    settings,
    vpc: network.vpc,
    albSg: network.albSg,
    appSg: network.appSg,
    db: data.db,
    dbName: data.dbName,
    appSecrets: data.appSecrets,
    contractsBucket: core.contractsBucket,
    kycBucket: core.kycBucket,
    dataKey: core.dataKey,
    deploying,
    ...(alertEmail ? { alertEmail } : {}),
    ...(domain ? { publicBaseUrl: `https://${host}` } : stagingPublicBaseUrl ? { publicBaseUrl: stagingPublicBaseUrl } : {}),
  });
  const waf = new WafStack(app, `${p}-waf`, { env: usEast1, crossRegionReferences: true });
  const edge = new EdgeStack(app, `${p}-edge`, {
    env,
    crossRegionReferences: true,
    alb: api.alb,
    webAclArn: waf.webAclArn,
    webApps,
    ...(domain ? { domain } : {}),
  });
  if (domain) {
    new RecordsStack(app, `${p}-records`, { env: usEast1, crossRegionReferences: true, zone: dns.zone, host, distribution: edge.distribution });
  }
}

app.synth();
