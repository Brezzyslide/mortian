import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { beforeAll, describe, expect, it } from 'vitest';
import { AppStack } from '../lib/app-stack.js';
import { CoreStack } from '../lib/core-stack.js';
import { DataStack } from '../lib/data-stack.js';
import { EdgeStack, ROOT_REDIRECT, SPA_REWRITE } from '../lib/edge-stack.js';
import { NetworkStack } from '../lib/network-stack.js';
import { STAGES, type StageSettings } from '../lib/stage.js';
import { WafStack } from '../lib/waf-stack.js';

const env = { account: '111111111111', region: 'af-south-1' };
const consoleDist = mkdtempSync(join(tmpdir(), 'console-'));
writeFileSync(join(consoleDist, 'index.html'), '<!doctype html>');

function build(settings: StageSettings, domain?: { name: string; certificateArn: string }, publicBaseUrl: string | null = 'https://api.example.com', deploying = true) {
  const app = new App();
  const network = new NetworkStack(app, 'net', { env, settings });
  const core = new CoreStack(app, 'core', { env, stage: settings.stage, slug: 't' });
  const data = new DataStack(app, 'data', { env, settings, vpc: network.vpc, dbSg: network.dbSg, dataKey: core.dataKey });
  const api = new AppStack(app, 'app', {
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
    ...(publicBaseUrl ? { publicBaseUrl } : {}),
    deploying,
  });
  const waf = new WafStack(app, 'waf', { env: { ...env, region: 'us-east-1' }, crossRegionReferences: true });
  const edge = new EdgeStack(app, 'edge', {
    env,
    crossRegionReferences: true,
    alb: api.alb,
    webAclArn: waf.webAclArn,
    webApps: [
      { prefix: 'app', distPath: consoleDist },
      { prefix: 'console', distPath: consoleDist },
      { prefix: 'sign', distPath: consoleDist },
    ],
    ...(domain ? { domain } : {}),
  });
  return {
    core: Template.fromStack(core),
    network: Template.fromStack(network),
    data: Template.fromStack(data),
    app: Template.fromStack(api),
    waf: Template.fromStack(waf),
    edge: Template.fromStack(edge),
  };
}

let staging: ReturnType<typeof build>;
let prod: ReturnType<typeof build>;
beforeAll(() => {
  staging = build(STAGES.staging);
  prod = build(STAGES.prod, { name: 'api.example.com', certificateArn: 'arn:aws:acm:us-east-1:111111111111:certificate/x' });
}, 120_000);

describe('network', () => {
  it('opens Postgres only to the API security group, and nothing to the internet', () => {
    const ingress = Object.values(staging.network.findResources('AWS::EC2::SecurityGroupIngress')) as {
      Properties: { FromPort: number; CidrIp?: string; SourceSecurityGroupId?: unknown };
    }[];
    const groups = Object.values(staging.network.findResources('AWS::EC2::SecurityGroup')) as {
      Properties: { SecurityGroupIngress?: { CidrIp?: string }[] };
    }[];
    const inline = groups.flatMap((g) => g.Properties.SecurityGroupIngress ?? []);
    expect([...ingress.map((r) => r.Properties), ...inline].some((r) => r.CidrIp === '0.0.0.0/0')).toBe(false);
    const pg = ingress.filter((r) => r.Properties.FromPort === 5432);
    expect(pg).toHaveLength(1);
    expect(JSON.stringify(pg[0]!.Properties.SourceSecurityGroupId)).toContain('AppSg');
  });
});

describe('database', () => {
  it('is encrypted, private and forces TLS', () => {
    staging.data.hasResourceProperties('AWS::RDS::DBInstance', {
      StorageEncrypted: true,
      PubliclyAccessible: false,
      Engine: 'postgres',
    });
    staging.data.hasResourceProperties('AWS::RDS::DBParameterGroup', { Parameters: { 'rds.force_ssl': '1' } });
  });

  it('production is multi-AZ, deletion-protected, 30-day backups', () => {
    prod.data.hasResourceProperties('AWS::RDS::DBInstance', {
      MultiAZ: true,
      DeletionProtection: true,
      BackupRetentionPeriod: 30,
    });
  });

  it('every application secret is generated, none is written into the template', () => {
    const s = prod.data.findResources('AWS::SecretsManager::Secret');
    expect(Object.keys(s).length).toBe(8); // 7 app secrets (the two Paystack ones and Firebase's are placeholders until pasted in) + the RDS credentials
    for (const r of Object.values(s)) {
      const props = (r as { Properties: Record<string, unknown> }).Properties;
      expect(props['GenerateSecretString']).toBeDefined();
      expect(props['SecretString']).toBeUndefined();
    }
  });
});

describe('application', () => {
  it('load balancer is internal and only CloudFront may reach it', () => {
    staging.app.hasResourceProperties('AWS::ElasticLoadBalancingV2::LoadBalancer', { Scheme: 'internal' });
    staging.app.hasResourceProperties('AWS::EC2::SecurityGroupIngress', {
      FromPort: 80,
      SourcePrefixListId: Match.anyValue(),
    });
  });

  it('secrets reach containers as secret references, never as plain environment values', () => {
    const defs = staging.app.findResources('AWS::ECS::TaskDefinition');
    for (const d of Object.values(defs)) {
      const c = (d as { Properties: { ContainerDefinitions: { Environment?: { Name: string }[]; Secrets?: { Name: string }[]; ReadonlyRootFilesystem?: boolean }[] } }).Properties
        .ContainerDefinitions[0]!;
      const envNames = (c.Environment ?? []).map((e) => e.Name);
      const secretNames = (c.Secrets ?? []).map((e) => e.Name);
      for (const name of ['AUTH_JWT_SECRET', 'AUTH_OTP_PEPPER', 'AUTH_FIELD_KEY', 'DB_PASSWORD', 'COLLECTIONS_WEBHOOK_SECRET']) {
        expect(envNames).not.toContain(name);
        expect(secretNames).toContain(name);
      }
      expect(c.ReadonlyRootFilesystem).toBe(true);
    }
  });

  it('the Paystack key reaches the API only as a secret, and only once the stage switches to Paystack', () => {
    const container = (t: ReturnType<typeof build>['app']) =>
      (Object.values(t.findResources('AWS::ECS::TaskDefinition'))[0] as {
        Properties: { ContainerDefinitions: { Environment?: { Name: string; Value: string }[]; Secrets?: { Name: string }[] }[] };
      }).Properties.ContainerDefinitions[0]!;
    const sandbox = container(build({ ...STAGES.staging, paymentsProvider: 'sandbox' }).app);
    expect((sandbox.Secrets ?? []).map((x) => x.Name)).not.toContain('PAYSTACK_SECRET_KEY');
    expect(sandbox.Environment).toEqual(expect.arrayContaining([{ Name: 'PAYMENTS_PROVIDER', Value: 'sandbox' }]));
    const repayOnly = container(build({ ...STAGES.staging, collectionsProvider: 'paystack' }).app);
    expect((repayOnly.Secrets ?? []).map((x) => x.Name)).toContain('PAYSTACK_SECRET_KEY');
    expect(repayOnly.Environment).toEqual(expect.arrayContaining([{ Name: 'COLLECTIONS_PROVIDER', Value: 'paystack' }]));
    const live = container(build({ ...STAGES.staging, paymentsProvider: 'paystack' }).app);
    expect((live.Secrets ?? []).map((x) => x.Name)).toContain('PAYSTACK_SECRET_KEY');
    expect((live.Environment ?? []).map((x) => x.Name)).not.toContain('PAYSTACK_SECRET_KEY');
    expect(live.Environment).toEqual(
      expect.arrayContaining([
        { Name: 'PAYMENTS_PROVIDER', Value: 'paystack' },
        { Name: 'PAYSTACK_CUSTOMER_EMAIL_DOMAIN', Value: 'customers.api.example.com' },
        { Name: 'PAYSTACK_CALLBACK_BASE_URL', Value: 'https://api.example.com/app/' },
      ]),
    );
  }, 120_000);

  it('API can write and read only the contracts prefix of the archive, and knows where signers go', () => {
    const policies = JSON.stringify(staging.app.findResources('AWS::IAM::Policy'));
    expect(policies).toContain('/contracts/*');
    expect(policies).not.toContain('s3:DeleteObject');
    const defs = JSON.stringify(staging.app.findResources('AWS::ECS::TaskDefinition'));
    expect(defs).toContain('https://api.example.com/sign/');
    expect(defs).toContain('CONTRACTS_BUCKET');
  });

  it('runs the daily job at 00:05 Lagos and alerts when it fails', () => {
    staging.app.hasResourceProperties('AWS::Events::Rule', { ScheduleExpression: 'cron(5 23 * * ? *)' });
    staging.app.hasResourceProperties('AWS::Events::Rule', {
      EventPattern: Match.objectLike({ 'detail-type': ['ECS Task State Change'] }),
    });
  });

  it('rolls back failed deployments', () => {
    staging.app.hasResourceProperties('AWS::ECS::Service', {
      DeploymentConfiguration: Match.objectLike({ DeploymentCircuitBreaker: { Enable: true, Rollback: true } }),
    });
  });
});

describe('edge', () => {
  it('rate-limits auth endpoints per IP', () => {
    staging.waf.hasResourceProperties('AWS::WAFv2::WebACL', {
      Scope: 'CLOUDFRONT',
      Rules: Match.arrayWith([
        Match.objectLike({
          Name: 'auth-rate-limit',
          Statement: { RateBasedStatement: Match.objectLike({ Limit: 100, AggregateKeyType: 'IP' }) },
        }),
      ]),
    });
  });

  it('reaches the API through a VPC origin, never caches, redirects to HTTPS', () => {
    staging.edge.resourceCountIs('AWS::CloudFront::VpcOrigin', 1);
    staging.edge.hasResourceProperties('AWS::CloudFront::Distribution', {
      DistributionConfig: Match.objectLike({
        DefaultCacheBehavior: Match.objectLike({ ViewerProtocolPolicy: 'redirect-to-https' }),
      }),
    });
  });

  it('serves the console from a private bucket under /console with a strict CSP', () => {
    staging.edge.hasResourceProperties('AWS::S3::Bucket', {
      PublicAccessBlockConfiguration: Match.objectLike({ BlockPublicAcls: true, RestrictPublicBuckets: true }),
    });
    staging.edge.resourceCountIs('AWS::CloudFront::OriginAccessControl', 1);
    staging.edge.hasResourceProperties('AWS::CloudFront::Distribution', {
      DistributionConfig: Match.objectLike({
        CacheBehaviors: Match.arrayWith([
          Match.objectLike({ PathPattern: '/app*', ViewerProtocolPolicy: 'redirect-to-https' }),
          Match.objectLike({ PathPattern: '/console*', ViewerProtocolPolicy: 'redirect-to-https' }),
          Match.objectLike({ PathPattern: '/sign*', ViewerProtocolPolicy: 'redirect-to-https' }),
        ]),
      }),
    });
    staging.edge.hasResourceProperties('AWS::CloudFront::ResponseHeadersPolicy', {
      ResponseHeadersPolicyConfig: Match.objectLike({
        SecurityHeadersConfig: Match.objectLike({
          ContentSecurityPolicy: Match.objectLike({ ContentSecurityPolicy: Match.stringLikeRegexp("frame-ancestors 'none'") }),
        }),
      }),
    });
  });

  it('only the customer app allows Google Maps and sends its origin as referrer (the key is referrer-restricted)', () => {
    const policies = Object.values(staging.edge.findResources('AWS::CloudFront::ResponseHeadersPolicy')).map(
      (r) => (r as { Properties: { ResponseHeadersPolicyConfig: { SecurityHeadersConfig: { ContentSecurityPolicy: { ContentSecurityPolicy: string }; ReferrerPolicy: { ReferrerPolicy: string } } } } }).Properties.ResponseHeadersPolicyConfig.SecurityHeadersConfig,
    );
    const app = policies.find((p) => p.ContentSecurityPolicy.ContentSecurityPolicy.includes('googleapis.com'))!;
    const strict = policies.find((p) => !p.ContentSecurityPolicy.ContentSecurityPolicy.includes('googleapis.com'))!;
    expect(app.ReferrerPolicy.ReferrerPolicy).toBe('strict-origin-when-cross-origin');
    expect(app.ContentSecurityPolicy.ContentSecurityPolicy).toContain("frame-ancestors 'none'");
    expect(strict.ReferrerPolicy.ReferrerPolicy).toBe('no-referrer');
    expect(strict.ContentSecurityPolicy.ContentSecurityPolicy).toContain("script-src 'self';");
    expect(strict.ContentSecurityPolicy.ContentSecurityPolicy).not.toContain('unsafe');
    const behaviours = (Object.values(staging.edge.findResources('AWS::CloudFront::Distribution'))[0] as {
      Properties: { DistributionConfig: { CacheBehaviors: { PathPattern: string; ResponseHeadersPolicyId: unknown }[] } };
    }).Properties.DistributionConfig.CacheBehaviors;
    const id = (p: string) => JSON.stringify(behaviours.find((b) => b.PathPattern === p)!.ResponseHeadersPolicyId);
    expect(id('/app*')).not.toBe(id('/console*'));
    expect(id('/sign*')).toBe(id('/console*'));
  });

  it('production uses its own domain with TLS 1.2+', () => {
    prod.edge.hasResourceProperties('AWS::CloudFront::Distribution', {
      DistributionConfig: Match.objectLike({
        Aliases: ['api.example.com'],
        ViewerCertificate: Match.objectLike({ MinimumProtocolVersion: 'TLSv1.2_2021' }),
      }),
    });
  });
});

describe('console SPA rewrite function', () => {
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  const handler = new Function(`${SPA_REWRITE}; return handler;`)() as (e: { request: { uri: string } }) => {
    uri?: string;
    statusCode?: number;
  };
  const run = (uri: string) => handler({ request: { uri } });

  it.each([
    ['/console/', '/console/index.html'],
    ['/console/accounts/FA-000123', '/console/index.html'],
    ['/console/approvals', '/console/index.html'],
    ['/console/assets/index-abc.js', '/console/assets/index-abc.js'],
    ['/console/assets/index-abc.css', '/console/assets/index-abc.css'],
    ['/sign/', '/sign/index.html'],
    ['/app/accounts/FA-000007', '/app/index.html'],
    ['/app/assets/index-abc.js', '/app/assets/index-abc.js'],
    ['/sign/assets/index-abc.js', '/sign/assets/index-abc.js'],
    ['/v1/health', '/v1/health'],
  ])('%s -> %s', (uri, expected) => {
    expect(run(uri).uri).toBe(expected);
  });

  it('redirects /console and /sign to their trailing-slash form', () => {
    expect(run('/console').statusCode).toBe(301);
    expect(run('/sign').statusCode).toBe(301);
    expect(run('/app').statusCode).toBe(301);
  });
});

describe('customer documents', () => {
  it('have their own encrypted bucket without object lock, and the API can only put and get under kyc/', () => {
    const buckets = staging.core.findResources('AWS::S3::Bucket');
    const docs = Object.entries(buckets).find(([id]) => id.startsWith('CustomerDocuments'))![1] as { Properties: Record<string, unknown> };
    expect(docs.Properties['ObjectLockEnabled']).toBeUndefined();
    expect(JSON.stringify(docs.Properties['BucketEncryption'])).toContain('aws:kms');
    expect(docs.Properties['PublicAccessBlockConfiguration']).toMatchObject({ BlockPublicAcls: true, RestrictPublicBuckets: true });
    const policies = JSON.stringify(staging.app.findResources('AWS::IAM::Policy'));
    expect(policies).toContain('/kyc/*');
    expect(policies).not.toMatch(/s3:DeleteObject/);
    staging.app.hasResourceProperties('AWS::ECS::TaskDefinition', {
      ContainerDefinitions: Match.arrayWith([Match.objectLike({ Environment: Match.arrayWith([Match.objectLike({ Name: 'KYC_BUCKET' })]) })]),
    });
  });

  it('the firewall counts, rather than blocks, large bodies; the other common rules still block', () => {
    staging.waf.hasResourceProperties('AWS::WAFv2::WebACL', {
      Rules: Match.arrayWith([
        Match.objectLike({
          Name: 'AWSManagedRulesCommonRuleSet',
          OverrideAction: { None: {} },
          Statement: {
            ManagedRuleGroupStatement: Match.objectLike({
              Name: 'AWSManagedRulesCommonRuleSet',
              RuleActionOverrides: [{ Name: 'SizeRestrictions_BODY', ActionToUse: { Count: {} } }],
            }),
          },
        }),
      ]),
    });
  });
});

describe('root redirect function', () => {
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  const handler = new Function(`${ROOT_REDIRECT}; return handler;`)() as (e: { request: { uri: string } }) => {
    uri?: string;
    statusCode?: number;
    headers?: { location: { value: string } };
  };

  it('sends the bare domain to the customer app', () => {
    const r = handler({ request: { uri: '/' } });
    expect(r.statusCode).toBe(302);
    expect(r.headers?.location.value).toBe('/app/');
  });

  it.each(['/v1/health', '/v1/me', '/v1/products', '/favicon.ico'])('leaves %s to the API', (uri) => {
    expect(handler({ request: { uri } }).uri).toBe(uri);
  });
});

describe('Paystack on staging', () => {
  const secretNames = (t: Template) => {
    const defs = Object.values(t.findResources('AWS::ECS::TaskDefinition')) as { Properties: { ContainerDefinitions: { Secrets?: { Name: string }[] }[] } }[];
    return new Set(defs.flatMap((d) => d.Properties.ContainerDefinitions.flatMap((c) => (c.Secrets ?? []).map((x) => x.Name))));
  };

  it('staging runs payments on Paystack with the secret key, and keeps repayment accounts on the sandbox', () => {
    expect(STAGES.staging).toMatchObject({ paymentsProvider: 'paystack', collectionsProvider: 'sandbox' });
    expect(STAGES.prod.paymentsProvider).toBe('sandbox');
    const names = secretNames(build(STAGES.staging).app);
    expect(names.has('PAYSTACK_SECRET_KEY')).toBe(true);
    // Not until the whsec_ value is in the secret: anything else in it stops the API starting.
    expect(names.has('PAYSTACK_WEBHOOK_SECRETS')).toBe(false);
  });

  it('webhook signing passes the dashboard signing secret once switched on', () => {
    expect(secretNames(build({ ...STAGES.staging, paystackWebhookSigning: true }).app).has('PAYSTACK_WEBHOOK_SECRETS')).toBe(true);
  });

  it('refuses to build Paystack without the public address, rather than deploy an API that cannot start', () => {
    expect(() => build(STAGES.staging, undefined, null)).toThrow(/Paystack needs the public address/);
    expect(() => build({ ...STAGES.staging, paymentsProvider: 'sandbox' }, undefined, null)).not.toThrow();
    // A plain synth (CI, no deploy) only warns, so the build stays green while the address is being set.
    expect(() => build(STAGES.staging, undefined, null, false)).not.toThrow();
  });
});

describe('push to the phone apps', () => {
  const secretNames = (t: Template) => {
    const defs = Object.values(t.findResources('AWS::ECS::TaskDefinition')) as { Properties: { ContainerDefinitions: { Secrets?: { Name: string }[] }[] } }[];
    return new Set(defs.flatMap((d) => d.Properties.ContainerDefinitions.flatMap((c) => (c.Secrets ?? []).map((x) => x.Name))));
  };
  it('the Firebase key reaches the API only once the stage switches push on (after the real key is saved)', () => {
    // Staging: on (its key is saved). Production: off until its own key is.
    expect(STAGES.staging.fcmPush).toBe(true);
    expect(STAGES.prod.fcmPush).toBe(false);
    expect(secretNames(build(STAGES.staging).app).has('FCM_SERVICE_ACCOUNT')).toBe(true);
    expect(secretNames(build({ ...STAGES.staging, fcmPush: false }).app).has('FCM_SERVICE_ACCOUNT')).toBe(false);
  });
});

