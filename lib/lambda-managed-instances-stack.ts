import * as cdk from 'aws-cdk-lib'
import * as path from "path"
import { Duration, StackProps } from "aws-cdk-lib"
import { Construct } from "constructs"

import * as eventsources from "aws-cdk-lib/aws-lambda-event-sources"
import * as apigwv2 from "aws-cdk-lib/aws-apigatewayv2"
import * as integrations from "aws-cdk-lib/aws-apigatewayv2-integrations"
import * as ec2 from "aws-cdk-lib/aws-ec2"
import * as lambda from "aws-cdk-lib/aws-lambda"
import { NodejsFunction } from "aws-cdk-lib/aws-lambda-nodejs"
import * as sqs from "aws-cdk-lib/aws-sqs"

export class LambdaManagedInstancesStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: StackProps) {
    super(scope, id, props)

    // Managed Instances capacity providers run in a VPC.
    const vpc = new ec2.Vpc(this, 'MiVpc', {
      maxAzs: 2,
      natGateways: 1,
    })

    const capacityProviderSg = new ec2.SecurityGroup(this, 'CapacityProviderSg', {
      vpc,
      description: 'Security group for Lambda Managed Instances capacity provider',
      allowAllOutbound: true,
    })

    const capacityProvider = new lambda.CapacityProvider(this, 'CapacityProvider', {
      subnets: vpc.privateSubnets,
      securityGroups: [capacityProviderSg],
      maxVCpuCount: 16,
      // Example scaling policy
      scalingOptions: lambda.ScalingOptions.manual([
        lambda.TargetTrackingScalingPolicy.cpuUtilization(70),
      ]),
    })

    const dlq = new sqs.Queue(this, 'Dlq', {
      retentionPeriod: Duration.days(14),
    })

    const queue = new sqs.Queue(this, 'IngestionQueue', {
      visibilityTimeout: Duration.seconds(60),
      deadLetterQueue: { queue: dlq, maxReceiveCount: 3 },
    })

    // Worker running on Managed Instances
    const worker = new NodejsFunction(this, 'WorkerFn', {
      runtime: lambda.Runtime.NODEJS_22_X,
      entry: path.join(__dirname, '../worker/src/handler.ts'),
      handler: 'handler',
      timeout: Duration.seconds(30),
      memorySize: 4096,
      bundling: {
        minify: true,
        sourceMap: true,
        forceDockerBundling: false
      },
    })

    // Attach the function to the capacity provider (Managed Instances)
    capacityProvider.addFunction(worker, {
      perExecutionEnvironmentMaxConcurrency: 5,
      executionEnvironmentMemoryGiBPerVCpu: 4,
    })

    // Managed Instances requires running a published version (using alias here for stability)
    const workerVersion = worker.currentVersion
    const workerAlias = new lambda.Alias(this, 'WorkerAlias', {
      aliasName: 'live',
      version: workerVersion,
    })

    // SQS → Lambda trigger
    workerAlias.addEventSource(
      new eventsources.SqsEventSource(queue, {
        batchSize: 10,
        maxBatchingWindow: Duration.seconds(1),
        reportBatchItemFailures: true,
      }),
    )
    queue.grantConsumeMessages(workerAlias)

    // HTTP API → SQS direct integration
    const httpApi = new apigwv2.HttpApi(this, 'IngestHttpApi', {
      corsPreflight: {
        allowOrigins: ['*'],
        allowHeaders: ['content-type'],
        allowMethods: [apigwv2.CorsHttpMethod.POST, apigwv2.CorsHttpMethod.OPTIONS],
      },
    })

    // By default, the CDK integration expects $request.body.MessageBody.
    // Here we map the entire raw request body into SQS MessageBody instead. :contentReference[oaicite:2]{index=2}
    const sqsIntegration = new integrations.HttpSqsIntegration('SqsSendMessageIntegration', {
      queue,
      subtype: apigwv2.HttpIntegrationSubtype.SQS_SEND_MESSAGE,
      parameterMapping: apigwv2.ParameterMapping.fromObject({
        QueueUrl: apigwv2.MappingValue.custom(queue.queueUrl),
        MessageBody: apigwv2.MappingValue.custom('$request.body'),
      }),
    })

    httpApi.addRoutes({
      path: '/ingest',
      methods: [apigwv2.HttpMethod.POST],
      integration: sqsIntegration,
    })

    new cdk.CfnOutput(this, 'ApiEndpoint', { value: httpApi.apiEndpoint })
    new cdk.CfnOutput(this, 'QueueUrl', { value: queue.queueUrl })
    new cdk.CfnOutput(this, 'WorkerAliasArn', { value: workerAlias.functionArn })
  }
}
