const { DynamoDBClient } = require("@aws-sdk/client-dynamodb");
const { DynamoDBDocumentClient, PutCommand } = require("@aws-sdk/lib-dynamodb");
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));

exports.handler = async event => {
  const { roomID, playerID } = event.queryStringParameters ?? {};
  const connectionID = event.requestContext.connectionId;
  if (!roomID || !playerID || roomID.length > 64 || playerID.length > 256) return { statusCode: 400, body: "missing roomID or playerID" };
  try {
    const response = await fetch(process.env.SUPABASE_GAME_API_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        apikey: process.env.SUPABASE_PUBLISHABLE_KEY,
        authorization: `Bearer ${process.env.SUPABASE_PUBLISHABLE_KEY}`,
      },
      body: JSON.stringify({ operation: "room-state", roomID, playerID }),
    });
    if (response.status === 403) return { statusCode: 403, body: "not_room_member" };
    if (!response.ok) throw new Error(`membership_lookup_${response.status}`);
    const result = await response.json();
    if (!result.ok || !result.state) return { statusCode: 403, body: "not_room_member" };
    const now = Math.floor(Date.now() / 1000);
    await ddb.send(new PutCommand({
      TableName: process.env.CONNECTIONS_TABLE,
      Item: { roomID, connectionKey: `${playerID}#${connectionID}`, playerRoom: `${roomID}#${playerID}`, playerID, connectionID, expiresAt: now + 120 },
    }));
    return { statusCode: 200, body: "connected" };
  } catch (error) {
    console.error("connect failed", error);
    return { statusCode: 500, body: "connection_setup_failed" };
  }
};
