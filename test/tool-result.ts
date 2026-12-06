import type { Client } from "@modelcontextprotocol/sdk/client/index.js";

// A tool that fails while running answers with a result carrying isError: true
// (argument errors stay protocol errors). Most tests only care about the
// failure's message, so this makes such a result reject with that message,
// the way a protocol error does. The difference between the two is pinned
// on its own in blind-audit-2026-12-06.test.ts.
export function rejectOnToolError(client: Client): Client {
  const call = client.callTool.bind(client);
  client.callTool = (async (...args: Parameters<Client["callTool"]>) => {
    const res: any = await call(...args);
    if (res?.isError) {
      const text = (res.content ?? []).map((c: any) => c?.text ?? "").join("\n");
      throw new Error(`tool error: ${text}`);
    }
    return res;
  }) as Client["callTool"];
  return client;
}
