import { CfnOutput, Fn, RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as targets from 'aws-cdk-lib/aws-route53-targets';
import type { Construct } from 'constructs';

/**
 * The company domain and what lives on it. Mortian is the business; each product gets a subdomain.
 * The marketing domains only redirect to the product.
 */
export const DOMAIN = {
  zone: 'mortian.com.ng',
  hosts: { staging: 'staging.ownam.mortian.com.ng', prod: 'ownam.mortian.com.ng' },
  redirects: ['youownam.com', 'youownam.com.ng'],
} as const;

/**
 * Company email (Google Workspace) on the company domain. These are public DNS values, not secrets.
 * The verification token comes from the Workspace admin console (Domains → verify). The DKIM key is
 * the public half, generated in Apps → Gmail → Authenticate email (selector "google", 2048-bit).
 * If it is ever regenerated there, update it here before moving DNS, or outgoing mail fails DKIM.
 */
export const MAIL = {
  googleVerification: 'google-site-verification=fM43PC-QEfV6CgPqHDTUOUJAt7WMOFfeXLVjS7SCeB8',
  // Google's current single-record setup (accounts created since April 2023).
  mx: { priority: 1, host: 'smtp.google.com' },
  spf: 'v=spf1 include:_spf.google.com ~all',
  dkim: { selector: 'google', value: 'v=DKIM1; k=rsa; p=MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAinF6cGu6GsLcISdwwoopWzYn5f2nvD32ziQEEsIP2cCAVtqE6JcZJeiAhsKE5TshR6fMMspSP6SXWezX9UghBB0bJ8ukNa8xMQiqScGde1BJ2VYvxuollB4DkXgdIFYYfaznlrHjji/iqaVQvLw3w9qC9aPaxVQNKz3dVjJ/F4Nq0y1wZcE9Im3SJBZJTUUxQVc+sDJXETD9igl1mTOaA+t4eVzm1MeecNVOms98b1lHk1gH1FS3QRCXYKHh3Qyx7ZZWfrqGqhd9VUkL1PaocM1+5gUWfuRnponcXt6wtmkkhBd+nSLotjy+sxTyEEWtRE4NXqg8HphP9IFXzMSGtQIDAQAB' },
  // Monitor only to start; tighten to quarantine once the reports show only Google sends for us.
  dmarc: 'v=DMARC1; p=none; rua=mailto:dmarc@mortian.com.ng',
} as const;

/** The marketing domains send no mail: say so, so nobody can send mail that passes as them. */
export const NO_MAIL = { spf: 'v=spf1 -all', dmarc: 'v=DMARC1; p=reject' } as const;

/**
 * The DNS zones (Route 53). Deployed first and on its own: the registrar must then be pointed at
 * the name servers this prints before any certificate can be issued (docs/deploy.md, "Domain").
 * Hosted zones are global; the stack sits in us-east-1 beside the CloudFront certificates.
 */
export class DnsStack extends Stack {
  readonly zone: route53.IHostedZone;
  readonly redirectZones: Record<string, route53.IHostedZone>;

  constructor(scope: Construct, id: string, props: StackProps) {
    super(scope, id, props);
    const zone = new route53.PublicHostedZone(this, 'Zone', { zoneName: DOMAIN.zone, comment: 'Company domain: products live on subdomains' });
    // Kept if the stack is ever deleted: a new zone gets new name servers and the registrar would point at nothing.
    zone.applyRemovalPolicy(RemovalPolicy.RETAIN);
    this.zone = zone;
    new CfnOutput(this, 'NameServers', { value: Fn.join(' ', zone.hostedZoneNameServers!), description: `Set these at the registrar for ${DOMAIN.zone}` });
    // Company email. One TXT record set at the apex holds every apex TXT value (Route 53 allows one set per name).
    new route53.TxtRecord(this, 'ApexTxt', { zone, values: [MAIL.googleVerification, MAIL.spf] });
    new route53.MxRecord(this, 'Mx', { zone, values: [{ priority: MAIL.mx.priority, hostName: MAIL.mx.host }] });
    new route53.TxtRecord(this, 'Dmarc', { zone, recordName: '_dmarc', values: [MAIL.dmarc] });
    // Over 255 characters: CDK splits it into several strings in one record, which is how DNS carries long TXT values.
    new route53.TxtRecord(this, 'Dkim', { zone, recordName: `${MAIL.dkim.selector}._domainkey`, values: [MAIL.dkim.value] });
    this.redirectZones = {};
    DOMAIN.redirects.forEach((name, i) => {
      const z = new route53.PublicHostedZone(this, `RedirectZone${i}`, { zoneName: name, comment: 'Marketing domain: redirects to the product' });
      z.applyRemovalPolicy(RemovalPolicy.RETAIN);
      this.redirectZones[name] = z;
      // No mail: a null MX (RFC 7505), SPF that allows no sender, and DMARC that rejects.
      new route53.MxRecord(this, `NullMx${i}`, { zone: z, values: [{ priority: 0, hostName: '.' }] });
      new route53.TxtRecord(this, `NoMailSpf${i}`, { zone: z, values: [NO_MAIL.spf] });
      new route53.TxtRecord(this, `NoMailDmarc${i}`, { zone: z, recordName: '_dmarc', values: [NO_MAIL.dmarc] });
      new CfnOutput(this, `NameServers${i}`, { value: Fn.join(' ', z.hostedZoneNameServers!), description: `Set these at the registrar for ${name}` });
    });
  }
}

/**
 * A stage's certificate (us-east-1, as CloudFront requires), validated by DNS in the zone.
 * Only deployable once the registrar points at the zone, or validation waits until it times out.
 */
export class CertStack extends Stack {
  readonly certificate: acm.ICertificate;

  constructor(scope: Construct, id: string, props: StackProps & { zone: route53.IHostedZone; host: string }) {
    super(scope, id, props);
    this.certificate = new acm.Certificate(this, 'Cert', { domainName: props.host, validation: acm.CertificateValidation.fromDns(props.zone) });
  }
}

/** The stage's address in DNS, pointing at its CloudFront distribution (IPv4 and IPv6). */
export class RecordsStack extends Stack {
  constructor(scope: Construct, id: string, props: StackProps & { zone: route53.IHostedZone; host: string; distribution: cloudfront.IDistribution }) {
    super(scope, id, props);
    const target = route53.RecordTarget.fromAlias(new targets.CloudFrontTarget(props.distribution));
    const recordName = props.host;
    new route53.ARecord(this, 'A', { zone: props.zone, recordName, target });
    new route53.AaaaRecord(this, 'AAAA', { zone: props.zone, recordName, target });
  }
}

/** CloudFront Function: every request to a marketing domain goes to the product, permanently. */
export const redirectFunction = (to: string) => `
function handler(event) {
  return { statusCode: 301, statusDescription: 'Moved Permanently', headers: { location: { value: '${to}' }, 'cache-control': { value: 'max-age=3600' } } };
}`;

/**
 * youownam.com and youownam.com.ng (and www.) redirect to the product. A CloudFront Function
 * answers every request, so the origin is never contacted.
 */
export class RedirectStack extends Stack {
  constructor(scope: Construct, id: string, props: StackProps & { zones: Record<string, route53.IHostedZone>; to: string }) {
    super(scope, id, props);
    const names = Object.keys(props.zones).flatMap((n) => [n, `www.${n}`]);
    const zonesByName = Object.fromEntries(Object.entries(props.zones).flatMap(([n, z]) => [[n, z], [`www.${n}`, z]]));
    const cert = new acm.Certificate(this, 'Cert', {
      domainName: names[0]!,
      subjectAlternativeNames: names.slice(1),
      validation: acm.CertificateValidation.fromDnsMultiZone(zonesByName),
    });
    const fn = new cloudfront.Function(this, 'Redirect', { runtime: cloudfront.FunctionRuntime.JS_2_0, code: cloudfront.FunctionCode.fromInline(redirectFunction(props.to)) });
    const dist = new cloudfront.Distribution(this, 'Dist', {
      comment: 'Marketing domains: redirect to the product',
      domainNames: names,
      certificate: cert,
      minimumProtocolVersion: cloudfront.SecurityPolicyProtocol.TLS_V1_2_2021,
      priceClass: cloudfront.PriceClass.PRICE_CLASS_100,
      defaultBehavior: {
        origin: new origins.HttpOrigin(new URL(props.to).hostname),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
        functionAssociations: [{ function: fn, eventType: cloudfront.FunctionEventType.VIEWER_REQUEST }],
      },
    });
    const target = route53.RecordTarget.fromAlias(new targets.CloudFrontTarget(dist));
    for (const [name, zone] of Object.entries(zonesByName)) {
      const safe = name.replace(/[^a-z0-9]/gi, '');
      new route53.ARecord(this, `A${safe}`, { zone, recordName: name, target });
      new route53.AaaaRecord(this, `AAAA${safe}`, { zone, recordName: name, target });
    }
  }
}
