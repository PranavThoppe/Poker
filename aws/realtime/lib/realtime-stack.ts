import * as path from "node:path";
import * as cdk from "aws-cdk-lib";
import { Construct } from "constructs";
import * as apigwv2 from "aws-cdk-lib/aws-apigatewayv2";
import * as integrations from "aws-cdk-lib/aws-apigatewayv2-integrations";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as logs from "aws-cdk-lib/aws-logs";
import * as secretsmanager from "aws-cdk-lib/aws-secretsmanager";

interface RealtimeStackProps extends cdk.StackProps {
  secretName: string;
  supabaseGameApiUrl: string;
  supabasePublishableKey: string;
}

export class RealtimeStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: RealtimeStackProps) {
    super(scope, id, props);
    const fanoutSecret = new secretsmanager.Secret(this, "FanoutSecret", {
      secretName: props.secretName,
      generateSecretString: {
        secretStringTemplate: "{}",
        generateStringKey: "webhookHmacSecret",
        passwordLength: 64,
        excludePunctuation: true,
      },
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });
    const connections = new dynamodb.Table(this, "Connections", {
      partitionKey: { name: "roomID", type: dynamodb.AttributeType.STRING },
      sortKey: { name: "connectionKey", type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      timeToLiveAttribute: "expiresAt",
      encryption: dynamodb.TableEncryption.AWS_MANAGED,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });
    connections.addGlobalSecondaryIndex({
      indexName: "byPlayerRoom",
      partitionKey: { name: "playerRoom", type: dynamodb.AttributeType.STRING },
      sortKey: { name: "connectionID", type: dynamodb.AttributeType.STRING },
      projectionType: dynamodb.ProjectionType.ALL,
    });
    connections.addGlobalSecondaryIndex({
      indexName: "byConnection",
      partitionKey: { name: "connectionID", type: dynamodb.AttributeType.STRING },
      projectionType: dynamodb.ProjectionType.ALL,
    });

    const handler = (id: string, file: string, timeout = 10, needsFanoutSecret = false) => {
      const fn = new lambda.Function(this, id, {
        runtime: lambda.Runtime.NODEJS_22_X,
        handler: "index.handler",
        code: lambda.Code.fromAsset(path.join(process.cwd(), "handlers", file)),
        timeout: cdk.Duration.seconds(timeout),
        memorySize: 256,
        environment: {
          CONNECTIONS_TABLE: connections.tableName,
          ...(needsFanoutSecret ? { RUNTIME_SECRET_ARN: fanoutSecret.secretArn } : {}),
          ...(id === "ConnectHandler" ? {
            SUPABASE_GAME_API_URL: props.supabaseGameApiUrl,
            SUPABASE_PUBLISHABLE_KEY: props.supabasePublishableKey,
          } : {}),
        },
        logGroup: new logs.LogGroup(this, `${id}Logs`, {
          retention: logs.RetentionDays.ONE_MONTH,
          removalPolicy: cdk.RemovalPolicy.RETAIN,
        }),
      });
      if (needsFanoutSecret) fanoutSecret.grantRead(fn);
      connections.grantReadWriteData(fn);
      return fn;
    };
    const connect = handler("ConnectHandler", "connect");
    const disconnect = handler("DisconnectHandler", "disconnect");
    const message = handler("MessageHandler", "message");
    const fanout = handler("FanoutHandler", "fanout", 20, true);

    const webSocket = new apigwv2.WebSocketApi(this, "GameWebSocket", {
      connectRouteOptions: { integration: new integrations.WebSocketLambdaIntegration("ConnectIntegration", connect) },
      disconnectRouteOptions: { integration: new integrations.WebSocketLambdaIntegration("DisconnectIntegration", disconnect) },
      routeSelectionExpression: "$request.body.action",
    });
    webSocket.addRoute("heartbeat", { integration: new integrations.WebSocketLambdaIntegration("HeartbeatIntegration", message) });
    webSocket.addRoute("$default", { integration: new integrations.WebSocketLambdaIntegration("DefaultIntegration", message) });
    const stage = new apigwv2.WebSocketStage(this, "ProductionStage", {
      webSocketApi: webSocket,
      stageName: "prod",
      autoDeploy: true,
    });
    const managementEndpoint = cdk.Fn.join("", ["https://", webSocket.apiId, ".execute-api.", this.region, ".amazonaws.com/", stage.stageName]);
    fanout.addEnvironment("WEBSOCKET_MANAGEMENT_ENDPOINT", managementEndpoint);
    fanout.addEnvironment("WEBSOCKET_API_ID", webSocket.apiId);
    webSocket.grantManageConnections(fanout);

    const httpApi = new apigwv2.HttpApi(this, "FanoutHttpApi", { createDefaultStage: true });
    httpApi.addRoutes({
      path: "/fanout",
      methods: [apigwv2.HttpMethod.POST],
      integration: new integrations.HttpLambdaIntegration("FanoutIntegration", fanout),
    });

    new cdk.CfnOutput(this, "WebSocketUrl", { value: stage.url });
    new cdk.CfnOutput(this, "FanoutUrl", { value: `${httpApi.apiEndpoint}/fanout` });
    new cdk.CfnOutput(this, "FanoutSecretArn", { value: fanoutSecret.secretArn });
  }
}
