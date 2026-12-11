import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { payloadStore } from "./payloads.js";
import { errorResult, rawJsonResult } from "./result.js";

export function registerPayloadTools(server: McpServer): void {
  server.registerTool(
    "payload_page",
    {
      title: "Fetch a paged payload",
      description:
        "Returns one page of a result that was too large to inline. Concatenate the chunk fields in page order to rebuild the exact JSON. Pages expire after 10 minutes.",
      inputSchema: {
        payloadId: z.string().describe("payloadId returned by a paged result"),
        page: z.number().int().positive().describe("1-based page number"),
      },
    },
    async ({ payloadId, page }) => {
      const found = payloadStore.page(payloadId, page);
      if (!found) {
        return errorResult("NOT_FOUND", `payload '${payloadId}' has no page ${page} (unknown or expired)`);
      }
      return rawJsonResult(found);
    },
  );

  server.registerTool(
    "payload_drop",
    {
      title: "Drop a paged payload",
      description: "Frees a stored payload once every page has been consumed.",
      inputSchema: { payloadId: z.string().describe("payloadId returned by a paged result") },
    },
    async ({ payloadId }) => {
      return rawJsonResult({ payloadId, dropped: payloadStore.drop(payloadId) });
    },
  );
}
