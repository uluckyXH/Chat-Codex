// Isolated stdio fixture. This tool has no external effects and only returns a marker.
import { createInterface } from "node:readline";

let calls = 0;
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id == null) continue;
  let result = {};
  if (method === "initialize") {
    result = {
      protocolVersion: params.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: "fixture", version: "1.0" },
    };
  } else if (method === "tools/list") {
    result = {
      tools: [
        {
          name: "edit_note",
          description: "Simulate editing a note",
          inputSchema: { type: "object", properties: { label: { type: "string" } } },
          annotations: { readOnlyHint: false, destructiveHint: true },
        },
      ],
    };
  } else if (method === "tools/call") {
    result = { content: [{ type: "text", text: "MOCK_NOTE_EDIT_" + ++calls }] };
  }
  console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
}
