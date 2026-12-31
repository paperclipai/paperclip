import type { AwsAgentCoreRoleSetupResult } from "@paperclipai/shared";
import { AWS_MCP_STS_AUDIENCE } from "../connectors/aws/mcp-credentials.js";
import { awsConnectionRoleName } from "../connectors/aws/setup.js";
import { workloadIdentitySubject } from "../workload-identity.js";

export interface BuildAwsAgentCoreRoleSetupInput {
  issuer: string;
  connectionId: string;
  region: string;
  s3Bucket?: string;
}

export function buildAwsAgentCoreRoleSetup(
  input: BuildAwsAgentCoreRoleSetupInput,
): AwsAgentCoreRoleSetupResult {
  const roleName = awsConnectionRoleName(input.connectionId);
  const providerHost = input.issuer.replace(/^https:\/\//, "");
  const subject = workloadIdentitySubject(input.connectionId);
  const condition = {
    StringEquals: {
      [`${providerHost}:aud`]: AWS_MCP_STS_AUDIENCE,
      [`${providerHost}:sub`]: subject,
    },
  };
  const providerArn = `arn:aws:iam::ACCOUNT_ID:oidc-provider/${providerHost}`;
  const trustPolicy: Record<string, unknown> = {
    Version: "2012-10-17",
    Statement: [
      {
        Effect: "Allow",
        Principal: { Federated: providerArn },
        Action: "sts:AssumeRoleWithWebIdentity",
        Condition: condition,
      },
    ],
  };

  const statements: Array<Record<string, unknown>> = [
    {
      Sid: "PaperclipBedrockDiscovery",
      Effect: "Allow",
      Action: [
        "bedrock:ListInferenceProfiles",
        "bedrock:GetInferenceProfile",
        "bedrock:ListFoundationModels",
        "bedrock:GetFoundationModel",
        "bedrock:CallWithBearerToken",
      ],
      Resource: "*",
    },
    {
      Sid: "PaperclipBedrockInference",
      Effect: "Allow",
      Action: [
        "bedrock:InvokeModel",
        "bedrock:InvokeModelWithResponseStream",
        "bedrock:GetInvoke",
        "bedrock:DeleteInvoke",
      ],
      Resource: [
        "arn:aws:bedrock:*::foundation-model/*",
        "arn:aws:bedrock:*:*:inference-profile/*",
        "arn:aws:bedrock:*:*:application-inference-profile/*",
        "arn:aws:bedrock:*:*:project/*",
        "arn:aws:bedrock:*:*:default-prompt-router/*",
      ],
    },
    {
      Sid: "PaperclipAgentCoreDiscoveryAndInvoke",
      Effect: "Allow",
      Action: [
        "bedrock-agentcore:ListAgentRuntimes",
        "bedrock-agentcore:GetAgentRuntime",
        "bedrock-agentcore:ListAgentRuntimeEndpoints",
        "bedrock-agentcore:GetAgentRuntimeEndpoint",
        "bedrock-agentcore:InvokeAgentRuntime",
        "bedrock-agentcore:GetAgentCard",
        "bedrock-agentcore:StopRuntimeSession",
      ],
      Resource: "*",
    },
  ];

  if (input.s3Bucket) {
    statements.push({
      Sid: "PaperclipByocSnapshotBucket",
      Effect: "Allow",
      Action: ["s3:ListBucket", "s3:GetBucketLocation"],
      Resource: [`arn:aws:s3:::${input.s3Bucket}`],
    });
    statements.push({
      Sid: "PaperclipByocSnapshotObjects",
      Effect: "Allow",
      Action: ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"],
      Resource: [`arn:aws:s3:::${input.s3Bucket}/*`],
    });
  }

  const permissionsPolicy: Record<string, unknown> = {
    Version: "2012-10-17",
    Statement: statements,
  };

  const template = {
    AWSTemplateFormatVersion: "2010-09-09",
    Description: `Paperclip AWS Bedrock & AgentCore connection: IAM role trusting ${subject} from ${input.issuer}.`,
    Parameters: {
      CreateIdentityProvider: {
        Type: "String",
        AllowedValues: ["true", "false"],
        Default: "true",
        Description:
          "Choose false if this AWS account already has an IAM OIDC provider for this Paperclip issuer.",
      },
    },
    Conditions: {
      CreateProvider: {
        "Fn::Equals": [{ Ref: "CreateIdentityProvider" }, "true"],
      },
    },
    Resources: {
      PaperclipIdentityProvider: {
        Type: "AWS::IAM::OIDCProvider",
        Condition: "CreateProvider",
        DeletionPolicy: "Retain",
        UpdateReplacePolicy: "Retain",
        Properties: {
          Url: input.issuer,
          ClientIdList: [AWS_MCP_STS_AUDIENCE],
        },
      },
      PaperclipBedrockAgentCoreRole: {
        Type: "AWS::IAM::Role",
        Properties: {
          RoleName: roleName,
          MaxSessionDuration: 3600,
          AssumeRolePolicyDocument: {
            Version: "2012-10-17",
            Statement: [
              {
                Effect: "Allow",
                Principal: {
                  Federated: {
                    "Fn::If": [
                      "CreateProvider",
                      { "Fn::GetAtt": ["PaperclipIdentityProvider", "Arn"] },
                      {
                        "Fn::Sub": `arn:\${AWS::Partition}:iam::\${AWS::AccountId}:oidc-provider/${providerHost}`,
                      },
                    ],
                  },
                },
                Action: "sts:AssumeRoleWithWebIdentity",
                Condition: condition,
              },
            ],
          },
          Policies: [
            {
              PolicyName: "PaperclipBedrockAgentCoreAccess",
              PolicyDocument: permissionsPolicy,
            },
          ],
        },
      },
    },
    Outputs: {
      RoleArn: {
        Description: "Paste this Role ARN into Paperclip to finish connecting AWS Bedrock & AgentCore.",
        Value: { "Fn::GetAtt": ["PaperclipBedrockAgentCoreRole", "Arn"] },
      },
    },
  };

  const cloudFormationConsoleUrl = `https://${input.region}.console.aws.amazon.com/cloudformation/home?region=${encodeURIComponent(input.region)}#/stacks/create`;
  const agentSetupPrompt = [
    `Set up an AWS IAM OIDC provider and least-privilege role for Paperclip AWS Bedrock & AgentCore in region ${input.region}:`,
    `1. Ensure an IAM OIDC provider exists for URL "${input.issuer}" with audience "${AWS_MCP_STS_AUDIENCE}".`,
    `2. Create IAM role "${roleName}" trusting Federated principal "arn:aws:iam::<ACCOUNT_ID>:oidc-provider/${providerHost}" for action "sts:AssumeRoleWithWebIdentity" with StringEquals conditions "${providerHost}:aud" = "${AWS_MCP_STS_AUDIENCE}" and "${providerHost}:sub" = "${subject}".`,
    `3. Attach inline policy "PaperclipBedrockAgentCoreAccess" granting Amazon Bedrock inference/discovery and Amazon Bedrock AgentCore Runtime discovery/invocation permissions${input.s3Bucket ? ` plus S3 bucket "${input.s3Bucket}" access` : ""}.`,
    `4. Return the created IAM Role ARN so I can paste it into Paperclip.`,
  ].join("\n");

  return {
    connectionId: input.connectionId,
    issuer: input.issuer,
    audience: AWS_MCP_STS_AUDIENCE,
    subject,
    providerHost,
    roleName,
    region: input.region,
    trustPolicy,
    permissionsPolicy,
    cloudFormationTemplate: `${JSON.stringify(template, null, 2)}\n`,
    cloudFormationConsoleUrl,
    agentSetupPrompt,
  };
}
