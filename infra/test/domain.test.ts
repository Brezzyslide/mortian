import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import { Stack } from 'aws-cdk-lib';
import { describe, expect, it } from 'vitest';
import { CertStack, DOMAIN, DnsStack, MAIL, RecordsStack, redirectFunction, RedirectStack } from '../lib/domain-stacks.js';

const usEast1 = { account: '111111111111', region: 'us-east-1' };

describe('domain', () => {
  it('products live on subdomains of the company domain', () => {
    expect(DOMAIN.hosts.prod).toBe(`ownam.${DOMAIN.zone}`);
    expect(DOMAIN.hosts.staging.endsWith(`.${DOMAIN.zone}`)).toBe(true);
  });

  it('the zones are kept if the stack is deleted, and print their name servers', () => {
    const app = new App();
    const t = Template.fromStack(new DnsStack(app, 'dns', { env: usEast1 }));
    const zones = t.findResources('AWS::Route53::HostedZone');
    expect(Object.values(zones).map((z) => (z as { Properties: { Name: string } }).Properties.Name).sort()).toEqual(['mortian.com.ng.', 'youownam.com.', 'youownam.com.ng.']);
    for (const z of Object.values(zones)) expect((z as { DeletionPolicy: string }).DeletionPolicy).toBe('Retain');
    expect(Object.keys(t.findOutputs('*')).filter((k) => k.startsWith('NameServers'))).toHaveLength(3);
  });

  it('company email goes to Google Workspace, with verification, SPF and DMARC', () => {
    const t = Template.fromStack(new DnsStack(new App(), 'dns', { env: usEast1 }));
    t.hasResourceProperties('AWS::Route53::RecordSet', { Name: 'mortian.com.ng.', Type: 'MX', ResourceRecords: ['1 smtp.google.com'] });
    t.hasResourceProperties('AWS::Route53::RecordSet', { Name: 'mortian.com.ng.', Type: 'TXT', ResourceRecords: [`"${MAIL.googleVerification}"`, `"${MAIL.spf}"`] });
    t.hasResourceProperties('AWS::Route53::RecordSet', { Name: '_dmarc.mortian.com.ng.', Type: 'TXT', ResourceRecords: [`"${MAIL.dmarc}"`] });
    const dkim = Object.values(t.findResources('AWS::Route53::RecordSet')).map((r) => (r as { Properties: { Name: string; Type: string; ResourceRecords: string[] } }).Properties).find((p) => p.Name === 'google._domainkey.mortian.com.ng.');
    expect(dkim?.Type).toBe('TXT');
    // Split into <=255-character strings, which joined give back the key exactly.
    const parts = [...dkim!.ResourceRecords[0]!.matchAll(/"([^"]*)"/g)].map((m) => m[1]!);
    expect(parts.length).toBeGreaterThan(1);
    for (const part of parts) expect(part.length).toBeLessThanOrEqual(255);
    expect(parts.join('')).toBe(MAIL.dkim.value);
    // Route 53 allows one record set per name and type: every apex TXT value must be in the one set.
    const apexTxt = Object.values(t.findResources('AWS::Route53::RecordSet')).filter((r) => {
      const p = (r as { Properties: { Name: string; Type: string } }).Properties;
      return p.Name === 'mortian.com.ng.' && p.Type === 'TXT';
    });
    expect(apexTxt).toHaveLength(1);
  });

  it('the marketing domains declare that they send no mail', () => {
    const t = Template.fromStack(new DnsStack(new App(), 'dns', { env: usEast1 }));
    for (const name of DOMAIN.redirects) {
      t.hasResourceProperties('AWS::Route53::RecordSet', { Name: `${name}.`, Type: 'MX', ResourceRecords: ['0 .'] });
      t.hasResourceProperties('AWS::Route53::RecordSet', { Name: `${name}.`, Type: 'TXT', ResourceRecords: ['"v=spf1 -all"'] });
      t.hasResourceProperties('AWS::Route53::RecordSet', { Name: `_dmarc.${name}.`, Type: 'TXT', ResourceRecords: ['"v=DMARC1; p=reject"'] });
    }
  });

  it('a stage gets a DNS-validated certificate for its host and an IPv4 and IPv6 alias to its distribution', () => {
    const app = new App();
    const dns = new DnsStack(app, 'dns', { env: usEast1 });
    const certStack = new CertStack(app, 'cert', { env: usEast1, zone: dns.zone, host: DOMAIN.hosts.staging });
    const other = new Stack(app, 'other', { env: usEast1 });
    const dist = new cloudfront.Distribution(other, 'D', { defaultBehavior: { origin: new origins.HttpOrigin('example.com') } });
    const recStack = new RecordsStack(app, 'rec', { env: usEast1, zone: dns.zone, host: DOMAIN.hosts.staging, distribution: dist });
    const cert = Template.fromStack(certStack);
    cert.hasResourceProperties('AWS::CertificateManager::Certificate', { DomainName: 'staging.ownam.mortian.com.ng', ValidationMethod: 'DNS' });
    const rec = Template.fromStack(recStack);
    for (const type of ['A', 'AAAA']) rec.hasResourceProperties('AWS::Route53::RecordSet', { Name: 'staging.ownam.mortian.com.ng.', Type: type });
  });

  it('the marketing domains (and www.) redirect permanently to the product', () => {
    const app = new App();
    const dns = new DnsStack(app, 'dns', { env: usEast1 });
    const t = Template.fromStack(new RedirectStack(app, 'r', { env: usEast1, zones: dns.redirectZones, to: 'https://ownam.mortian.com.ng/app/' }));
    t.hasResourceProperties('AWS::CertificateManager::Certificate', { DomainName: 'youownam.com', SubjectAlternativeNames: ['www.youownam.com', 'youownam.com.ng', 'www.youownam.com.ng'] });
    expect(Object.keys(t.findResources('AWS::Route53::RecordSet'))).toHaveLength(8);
    // The function itself: every request gets a 301 to the product.
    const handler = new Function(`${redirectFunction('https://ownam.mortian.com.ng/app/')}; return handler;`)() as (e: unknown) => { statusCode: number; headers: { location: { value: string } } };
    expect(handler({ request: { uri: '/anything' } })).toMatchObject({ statusCode: 301, headers: { location: { value: 'https://ownam.mortian.com.ng/app/' } } });
  });
});
