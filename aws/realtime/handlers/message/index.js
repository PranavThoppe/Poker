const { DynamoDBClient } = require("@aws-sdk/client-dynamodb");
const { DynamoDBDocumentClient, QueryCommand, UpdateCommand } = require("@aws-sdk/lib-dynamodb");
const { ApiGatewayManagementApiClient, PostToConnectionCommand } = require("@aws-sdk/client-apigatewaymanagementapi");
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));

exports.handler = async event => {
  const connectionID = event.requestContext.connectionId;
  try {
    const found = await ddb.send(new QueryCommand({
      TableName: process.env.CONNECTIONS_TABLE,
      IndexName: "byConnection",
      KeyConditionExpression: "connectionID = :connectionID",
      ExpressionAttributeValues: { ":connectionID": connectionID },
      Limit: 1,
    }));
    const item = found.Items?.[0];
    if (!item) return { statusCode: 410, body: "connection_expired" };
    await ddb.send(new UpdateCommand({
      TableName: process.env.CONNECTIONS_TABLE,
      Key: { roomID: item.roomID, connectionKey: item.connectionKey },
      UpdateExpression: "SET expiresAt = :expiresAt",
      ExpressionAttributeValues: { ":expiresAt": Math.floor(Date.now() / 1000) + 120 },
    }));
    const client = new ApiGatewayManagementApiClient({ endpoint: process.env.WEBSOCKET_MANAGEMENT_ENDPOINT });
    await client.send(new PostToConnectionCommand({ ConnectionId: connectionID, Data: Buffer.from(JSON.stringify({ action: "heartbeat", ok: true })) }));
    return { statusCode: 200, body: "ok" };
  } catch (error) {
    console.error("heartbeat failed", error);
    return { statusCode: 500, body: "heartbeat_failed" };
  }
};
