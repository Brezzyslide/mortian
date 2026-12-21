import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Annotations, CfnOutput, Duration, Stack, type StackProps } from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as events from 'aws-cdk-lib/aws-events';
import * as iam from 'aws-cdk-lib/aws-iam';
import type * as kms from 'aws-cdk-lib/aws-kms';
import type * as s3 from 'aws-cdk-lib/aws-s3';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as logs from 'aws-cdk-lib/aws-logs';
import type * as rds from 'aws-cdk-lib/aws-rds';
import type * as secrets from 'aws-cdk-lib/aws-secretsmanager';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as subs from 'aws-cdk-lib/aws-sns-subscriptions';
import * as cr from 'aws-cdk-lib/custom-resources';
import type { Construct } from 'constructs';
import type { StageSettings } from './stage.js';

export interface AppStackProps extends StackProps {
  readonly settings: StageSettings;
  readonly vpc: ec2.IVpc;
  readonly albSg: ec2.SecurityGroup;
  readonly appSg: ec2.ISecurityGroup;
  readonly db: rds.DatabaseInstance;
  readonly dbName: string;
  readonly appSecrets: Record<'jwt' | 'otpPepper' | 'fieldKey' | 'webhook' | 'paystack' | 'paystackWebhook' | 'fcm', secrets.ISecret>;
  readonly alertEmail?: string;
  readonly contractsBucket: s3.IBucket;
  readonly kycBucket: s3.IBucket;
  readonly dataKey: kms.IKey;
  /** Public base URL (https://host). Signer links become <publicBaseUrl>/sign/#token. */
  readonly publicBaseUrl?: string;
  /** A real deploy (-c deploying=true): refuse settings the API would refuse at start. Plain synth (CI) only warns. */
  readonly deploying?: boolean;
}

const REPO_ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..');

/**
 * API on Fargate behind an internal load balancer (reachable only through CloudFront's
 * VPC origin), plus the daily arrears job as a scheduled one-off task from the same image.
 */
export class AppStack extends Stack {
  readonly alb: elbv2.ApplicationLoadBalancer;
  readonly alerts: sns.Topic;

  constructor(scope: Construct, id: string, props: AppStackProps) {
    super(scope, id, props);
    const s = props.settings;
    // Paystack needs the public address (receipt email domain, the page customers return to after paying);
    // without it the API would refuse to start. Fail the deploy here instead, with the fix.
    if ((s.paymentsProvider === 'paystack' || s.collectionsProvider === 'paystack') && !props.publicBaseUrl) {
      const msg = `${s.stage}: Paystack needs the public address. Set STAGING_PUBLIC_BASE_URL (or delegate the domain) before switching to Paystack.`;
      if (props.deploying) throw new Error(msg);
      Annotations.of(this).addWarning(msg);
    }

    const cluster = new ecs.Cluster(this, 'Cluster', {
      vpc: props.vpc,
      containerInsightsV2: ecs.ContainerInsights.ENABLED,
    });

    // Built by CDK from the repo during deploy (GitHub Actions has registry access).
    const image = ecs.ContainerImage.fromAsset(REPO_ROOT, { file: 'apps/api/Dockerfile' });

    const environment: Record<string, string> = {
      APP_ENV: s.appEnv,
      PORT: '3000',
      DB_HOST: props.db.instanceEndpoint.hostname,
      DB_PORT: props.db.instanceEndpoint.port.toString(),
      DB_NAME: props.dbName,
      DB_SSL_CA_FILE: '/etc/rds/global-bundle.pem',
      MESSAGING_PROVIDER: 'sandbox',
      COLLECTIONS_PROVIDER: s.collectionsProvider,
      PAYMENTS_PROVIDER: s.paymentsProvider,
      CONTRACTS_BUCKET: props.contractsBucket.bucketName,
      KYC_BUCKET: props.kycBucket.bucketName,
      ...(props.publicBaseUrl ? { SIGNING_BASE_URL: `${props.publicBaseUrl.replace(/\/$/, '')}/sign/` } : {}),
      ...(props.publicBaseUrl
        ? {
            // Paystack needs an email per payment; receipts go to <phone>@customers.<host>.
            PAYSTACK_CUSTOMER_EMAIL_DOMAIN: `customers.${new URL(props.publicBaseUrl).hostname}`,
            PAYSTACK_CALLBACK_BASE_URL: `${props.publicBaseUrl.replace(/\/$/, '')}/app/`,
          }
        : {}),
    };
    const dbSecret = props.db.secret!;
    const secretsMap: Record<string, ecs.Secret> = {
      DB_USER: ecs.Secret.fromSecretsManager(dbSecret, 'username'),
      DB_PASSWORD: ecs.Secret.fromSecretsManager(dbSecret, 'password'),
      AUTH_JWT_SECRET: ecs.Secret.fromSecretsManager(props.appSecrets.jwt),
      AUTH_OTP_PEPPER: ecs.Secret.fromSecretsManager(props.appSecrets.otpPepper),
      AUTH_FIELD_KEY: ecs.Secret.fromSecretsManager(props.appSecrets.fieldKey),
      COLLECTIONS_WEBHOOK_SECRET: ecs.Secret.fromSecretsManager(props.appSecrets.webhook),
      ...(s.paymentsProvider === 'paystack' || s.collectionsProvider === 'paystack' ? { PAYSTACK_SECRET_KEY: ecs.Secret.fromSecretsManager(props.appSecrets.paystack) } : {}),
      ...(s.paystackWebhookSigning ? { PAYSTACK_WEBHOOK_SECRETS: ecs.Secret.fromSecretsManager(props.appSecrets.paystackWebhook) } : {}),
      ...(s.fcmPush ? { FCM_SERVICE_ACCOUNT: ecs.Secret.fromSecretsManager(props.appSecrets.fcm) } : {}),
    };

    // ---------------- API service ----------------
    const apiLogs = new logs.LogGroup(this, 'ApiLogs', { retention: s.logRetentionDays as logs.RetentionDays });
    const apiTask = new ecs.FargateTaskDefinition(this, 'ApiTask', {
      cpu: s.taskCpu,
      memoryLimitMiB: s.taskMemoryMiB,
      runtimePlatform: { cpuArchitecture: ecs.CpuArchitecture.X86_64, operatingSystemFamily: ecs.OperatingSystemFamily.LINUX },
    });
    apiTask.addContainer('api', {
      image,
      environment: { ...environment, MIGRATE_ON_BOOT: 'true' }, // advisory-locked, safe with several tasks
      secrets: secretsMap,
      logging: ecs.LogDrivers.awsLogs({ logGroup: apiLogs, streamPrefix: 'api' }),
      portMappings: [{ containerPort: 3000 }],
      readonlyRootFilesystem: true,
      healthCheck: {
        command: ['CMD', 'node', '-e', "fetch('http://127.0.0.1:3000/v1/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"],
        interval: Duration.seconds(30),
        startPeriod: Duration.seconds(60),
      },
    });

    // Write-once access to the contracts archive. Identity policies only (the key policy trusts the
    // account), so the core stack never needs to reference this one.
    apiTask.addToTaskRolePolicy(
      new iam.PolicyStatement({
        actions: ['s3:PutObject', 's3:GetObject'],
        resources: [props.contractsBucket.arnForObjects('contracts/*')],
      }),
    );
    // Customer documents: write and read under kyc/ only. No delete: removal is an admin task.
    apiTask.addToTaskRolePolicy(
      new iam.PolicyStatement({
        actions: ['s3:PutObject', 's3:GetObject'],
        resources: [props.kycBucket.arnForObjects('kyc/*')],
      }),
    );
    apiTask.addToTaskRolePolicy(
      new iam.PolicyStatement({ actions: ['kms:GenerateDataKey', 'kms:Decrypt'], resources: [props.dataKey.keyArn] }),
    );

    const service = new ecs.FargateService(this, 'ApiService', {
      cluster,
      taskDefinition: apiTask,
      desiredCount: s.desiredCount,
      securityGroups: [props.appSg],
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
      circuitBreaker: { rollback: true },
      minHealthyPercent: 100,
      enableExecuteCommand: false,
    });
    const scaling = service.autoScaleTaskCount({ minCapacity: s.desiredCount, maxCapacity: s.maxCount });
    scaling.scaleOnCpuUtilization('Cpu', { targetUtilizationPercent: 60 });

    this.alb = new elbv2.ApplicationLoadBalancer(this, 'Alb', {
      vpc: props.vpc,
      internetFacing: false,
      securityGroup: props.albSg,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
      dropInvalidHeaderFields: true,
    });
    const listener = this.alb.addListener('Http', { port: 80, open: false });
    listener.addTargets('Api', {
      port: 3000,
      protocol: elbv2.ApplicationProtocol.HTTP,
      targets: [service],
      healthCheck: { path: '/v1/health', healthyHttpCodes: '200', interval: Duration.seconds(15) },
      deregistrationDelay: Duration.seconds(20),
    });

    // Allow the load balancer to receive only CloudFront origin-facing traffic. The managed
    // prefix list id differs per region, so it is looked up at deploy time.
    const prefixList = new cr.AwsCustomResource(this, 'CloudFrontPrefixList', {
      onUpdate: {
        service: 'EC2',
        action: 'describeManagedPrefixLists',
        parameters: { Filters: [{ Name: 'prefix-list-name', Values: ['com.amazonaws.global.cloudfront.origin-facing'] }] },
        physicalResourceId: cr.PhysicalResourceId.of('cloudfront-origin-facing'),
        outputPaths: ['PrefixLists.0.PrefixListId'],
      },
      policy: cr.AwsCustomResourcePolicy.fromSdkCalls({ resources: cr.AwsCustomResourcePolicy.ANY_RESOURCE }),
      installLatestAwsSdk: false,
    });
    // Declared in this stack (not via addIngressRule) so the network stack does not depend on it.
    new ec2.CfnSecurityGroupIngress(this, 'AlbFromCloudFront', {
      groupId: props.albSg.securityGroupId,
      sourcePrefixListId: prefixList.getResponseField('PrefixLists.0.PrefixListId'),
      ipProtocol: 'tcp',
      fromPort: 80,
      toPort: 80,
      description: 'CloudFront VPC origin only',
    });

    // ---------------- Alerts ----------------
    this.alerts = new sns.Topic(this, 'Alerts', { displayName: 'Platform alerts' });
    if (props.alertEmail) this.alerts.addSubscription(new subs.EmailSubscription(props.alertEmail));

    // ---------------- Daily arrears job ----------------
    const jobLogs = new logs.LogGroup(this, 'JobLogs', { retention: s.logRetentionDays as logs.RetentionDays });
    const jobTask = new ecs.FargateTaskDefinition(this, 'DailyJobTask', { cpu: 256, memoryLimitMiB: 512 });
    jobTask.addContainer('job', {
      image,
      command: ['node', 'dist/cli/daily-job.js'],
      environment,
      secrets: secretsMap,
      logging: ecs.LogDrivers.awsLogs({ logGroup: jobLogs, streamPrefix: 'daily' }),
      readonlyRootFilesystem: true,
    });
    // 23:05 UTC = 00:05 in Lagos (UTC+1, no daylight saving).
    new events.Rule(this, 'DailyJobSchedule', {
      schedule: events.Schedule.cron({ minute: '5', hour: '23' }),
      targets: [
        new targets.EcsTask({
          cluster,
          taskDefinition: jobTask,
          subnetSelection: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
          securityGroups: [props.appSg],
        }),
      ],
    });
    // Any job container that exits non-zero raises an alert.
    new events.Rule(this, 'DailyJobFailed', {
      eventPattern: {
        source: ['aws.ecs'],
        detailType: ['ECS Task State Change'],
        detail: {
          clusterArn: [cluster.clusterArn],
          taskDefinitionArn: [jobTask.taskDefinitionArn],
          lastStatus: ['STOPPED'],
          containers: { exitCode: [{ 'anything-but': 0 }] },
        },
      },
      targets: [new targets.SnsTopic(this.alerts)],
    });

    new CfnOutput(this, 'AlertsTopicArn', { value: this.alerts.topicArn });
    new CfnOutput(this, 'ClusterName', { value: cluster.clusterName });
  }
}
