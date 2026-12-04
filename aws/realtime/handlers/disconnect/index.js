const { DynamoDBClient } = require("@aws-sdk/client-dynamodb");
const { DynamoDBDocumentClient, QueryCommand, DeleteCommand } = require("@aws-sdk/lib-dynamodb");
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
    if (item) await ddb.send(new DeleteCommand({ TableName: process.env.CONNECTIONS_TABLE, Key: { roomID: item.roomID, connectionKey: item.connectionKey } }));
    return { statusCode: 200, body: "disconnected" };
  } catch (error) {
    console.error("disconnect cleanup failed", error);
    return { statusCode: 500, body: "disconnect_cleanup_failed" };
  }
};
