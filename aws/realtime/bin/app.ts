import * as cdk from "aws-cdk-lib";
import { RealtimeStack } from "../lib/realtime-stack";

const app = new cdk.App();
cdk.Tags.of(app).add("Project", "PokerGC");
new RealtimeStack(app, "PokerGCRealtimeStack", {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
  secretName: app.node.tryGetContext("runtimeSecretName") ?? "poker/realtime/runtime",
  supabaseGameApiUrl: app.node.tryGetContext("supabaseGameApiUrl") ?? "https://vyysmjvojjrwqjvobvfn.supabase.co/functions/v1/game-api",
  supabasePublishableKey: app.node.tryGetContext("supabasePublishableKey") ?? "sb_publishable_saZNPJbREI6CIt_mv7t7Lg_W3-Y3db_",
});
