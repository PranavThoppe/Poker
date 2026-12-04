const crypto = require("node:crypto");
const { DynamoDBClient } = require("@aws-sdk/client-dynamodb");
const { DynamoDBDocumentClient, QueryCommand, DeleteCommand } = require("@aws-sdk/lib-dynamodb");
const { SecretsManagerClient, GetSecretValueCommand } = require("@aws-sdk/client-secrets-manager");
const { ApiGatewayManagementApiClient, PostToConnectionCommand } = require("@aws-sdk/client-apigatewaymanagementapi");
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const secrets = new SecretsManagerClient({});
let configPromise;
const config = () => configPromise ??= secrets.send(new GetSecretValueCommand({ SecretId: process.env.RUNTIME_SECRET_ARN }))
  .then(result => JSON.parse(result.SecretString));

exports.handler = async event => {
  const rawBody = event.body ?? "";
  try {
    const timestamp = event.headers?.["x-poker-timestamp"] ?? event.headers?.["X-Poker-Timestamp"];
    const signature = event.headers?.["x-poker-signature"] ?? event.headers?.["X-Poker-Signature"];
    if (!/^\d{10}$/.test(timestamp ?? "") || Math.abs(Date.now() / 1000 - Number(timestamp)) > 300 || !/^[a-f0-9]{64}$/.test(signature ?? "")) {
      return { statusCode: 401, body: "invalid_signature" };
    }
    const { webhookHmacSecret } = await config();
    const expected = crypto.createHmac("sha256", webhookHmacSecret).update(`${timestamp}.${rawBody}`).digest();
    if (!crypto.timingSafeEqual(expected, Buffer.from(signature, "hex"))) return { statusCode: 401, body: "invalid_signature" };
    const payload = JSON.parse(rawBody);
    if (typeof payload.roomID !== "string" || !Array.isArray(payload.updates) || payload.updates.length > 32) return { statusCode: 400, body: "invalid_payload" };
    const client = new ApiGatewayManagementApiClient({ endpoint: process.env.WEBSOCKET_MANAGEMENT_ENDPOINT });
    let delivered = 0;
    await Promise.all(payload.updates.map(async update => {
      if (typeof update.playerID !== "string" || !update.state || !Number.isSafeInteger(update.serverVersion)) return;
      const result = await ddb.send(new QueryCommand({
        TableName: process.env.CONNECTIONS_TABLE,
        IndexName: "byPlayerRoom",
        KeyConditionExpression: "playerRoom = :playerRoom",
        ExpressionAttributeValues: { ":playerRoom": `${payload.roomID}#${update.playerID}` },
      }));
      await Promise.all((result.Items ?? []).map(async connection => {
        try {
          await client.send(new PostToConnectionCommand({ ConnectionId: connection.connectionID, Data: Buffer.from(JSON.stringify({ serverVersion: update.serverVersion, deadlineAt: update.deadlineAt ?? null, state: update.state })) }));
          delivered++;
        } catch (error) {
          if (error?.$metadata?.httpStatusCode !== 410) throw error;
          await ddb.send(new DeleteCommand({ TableName: process.env.CONNECTIONS_TABLE, Key: { roomID: connection.roomID, connectionKey: connection.connectionKey } }));
        }
      }));
    }));
    return { statusCode: 200, body: JSON.stringify({ delivered }) };
  } catch (error) {
    console.error("fanout failed", error);
    return { statusCode: 500, body: "fanout_failed" };
  }
};
