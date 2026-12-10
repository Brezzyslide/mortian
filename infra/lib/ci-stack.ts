import { CfnOutput, Duration, Stack, type StackProps } from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import type { Construct } from 'constructs';

export interface CiStackProps extends StackProps {
  /** owner/repo, e.g. "Brezzyslide/mortian" */
  readonly githubRepo: string;
  /**
   * GitHub's numeric owner and repository IDs. GitHub now puts them in the OIDC subject
   * (`repo:Owner@123/name@456:...`), so the trust policy must name them. They never change,
   * even if the owner or repo is renamed, so they also stop a newly created repo with the same
   * name from deploying. Seen in CloudTrail on the first deploy (10 Dec 2026).
   */
  readonly githubRepoIds?: { owner: string; repo: string };
}

/** Every OIDC subject the deploy role accepts: main, and the two deploy environments, in both formats. */
export function deploySubjects(githubRepo: string, ids?: { owner: string; repo: string }): string[] {
  const [owner, name] = githubRepo.split('/');
  const repos = [githubRepo];
  if (ids) repos.push(`${owner}@${ids.owner}/${name}@${ids.repo}`);
  return repos.flatMap((r) => [`repo:${r}:ref:refs/heads/main`, `repo:${r}:environment:staging`, `repo:${r}:environment:production`]);
}

/**
 * GitHub OIDC provider + a deploy role that only workflows on this repo's main branch
 * (and the staging/production environments) can assume. No long-lived AWS keys.
 * The role can only assume the CDK bootstrap roles, which do the actual deployment.
 */
export class CiStack extends Stack {
  constructor(scope: Construct, id: string, props: CiStackProps) {
    super(scope, id, props);

    // Native CloudFormation resource: no custom-resource Lambda needed.
    const provider = new iam.OidcProviderNative(this, 'GitHubOidc', {
      url: 'https://token.actions.githubusercontent.com',
      clientIds: ['sts.amazonaws.com'],
    });

    const role = new iam.Role(this, 'GitHubDeployRole', {
      roleName: `${id}-github-deploy`,
      maxSessionDuration: Duration.hours(1),
      assumedBy: new iam.WebIdentityPrincipal(provider.oidcProviderArn, {
        StringEquals: {
          'token.actions.githubusercontent.com:aud': 'sts.amazonaws.com',
        },
        StringLike: {
          'token.actions.githubusercontent.com:sub': deploySubjects(props.githubRepo, props.githubRepoIds),
        },
      }),
    });

    role.addToPolicy(
      new iam.PolicyStatement({
        actions: ['sts:AssumeRole'],
        resources: [`arn:aws:iam::${this.account}:role/cdk-*`],
      }),
    );

    new CfnOutput(this, 'DeployRoleArn', { value: role.roleArn });
  }
}
