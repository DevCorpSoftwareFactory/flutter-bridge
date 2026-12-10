import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { SessionManager } from "../session/manager.js";
import { asBridgeError } from "../util/errors.js";
import { errorResult, imageResult, jsonResult, textResult } from "./result.js";

const sessionId = z.string().optional().describe("Target session id (defaults to the most recently active session)");

interface TreeNode {
  id?: string;
  description?: string;
  type?: string;
  name?: string;
  children?: TreeNode[];
  [key: string]: unknown;
}

function walk(node: TreeNode, visit: (n: TreeNode, depth: number) => void, depth = 0): void {
  visit(node, depth);
  for (const child of node.children ?? []) walk(child, visit, depth + 1);
}

export function registerInspectTools(server: McpServer, manager: SessionManager): void {
  server.registerTool(
    "inspect_widget_tree",
    {
      title: "Widget tree",
      description:
        "Returns the Flutter widget tree from the built-in inspector. Modes: summary (user code only), full (every element) or previews (text previews). Optionally filter by type, text or key and limit depth.",
      inputSchema: {
        mode: z.enum(["summary", "full", "previews"]).optional().describe("Tree detail level (default summary)"),
        maxDepth: z.number().int().positive().optional().describe("Trim the returned tree beyond this depth"),
        type: z.string().optional().describe("Keep only nodes whose type contains this string (case-insensitive)"),
        text: z.string().optional().describe("Keep only nodes whose description contains this string"),
        sessionId,
      },
    },
    async ({ mode, maxDepth, type, text, sessionId: id }) => {
      try {
        const session = manager.get(id);
        const group = session.nextGroup("tree");
        const inspector = session.inspector;
        let tree: TreeNode;
        if (mode === "full") tree = (await inspector.rootWidget(group)) as TreeNode;
        else if (mode === "previews") tree = (await inspector.rootSummaryTree(group, true)) as TreeNode;
        else tree = (await inspector.rootSummaryTree(group)) as TreeNode;
        if (maxDepth !== undefined) trimDepth(tree, maxDepth);
        let count = 0;
        walk(tree, () => count++);
        if (type || text) {
          const filtered = filterTree(tree, (n) => matches(n, type, text));
          return jsonResult(filtered, `Filtered widget tree (${mode ?? "summary"})`);
        }
        return jsonResult(tree, `Widget tree (${mode ?? "summary"}): ${count} nodes`);
      } catch (err) {
        const e = asBridgeError(err);
        return errorResult(e.code, e.message);
      }
    },
  );

  server.registerTool(
    "inspect_details",
    {
      title: "Widget details subtree",
      description: "Returns the details subtree of one widget node (id from inspect_widget_tree): properties and children up to subtreeDepth.",
      inputSchema: { id: z.string().describe("Widget node id (the valueId field of a node from inspect_widget_tree)"), subtreeDepth: z.number().int().positive().optional(), sessionId },
    },
    async ({ id, subtreeDepth, sessionId: sid }) => {
      try {
        const session = manager.get(sid);
        const group = session.nextGroup("details");
        const tree = await session.inspector.detailsSubtree(id, group, subtreeDepth ?? 2);
        return jsonResult(tree, `Details for ${id}`);
      } catch (err) {
        const e = asBridgeError(err);
        return errorResult(e.code, e.message);
      }
    },
  );

  server.registerTool(
    "inspect_properties",
    {
      title: "Widget properties",
      description: "Returns the diagnostic properties of a widget node (color, size, constraints, state, etc.).",
      inputSchema: { id: z.string().describe("Widget node id (the valueId field of a node from inspect_widget_tree)"), sessionId },
    },
    async ({ id, sessionId: sid }) => {
      try {
        const session = manager.get(sid);
        const group = session.nextGroup("props");
        const props = await session.inspector.properties(id, group);
        return jsonResult(props, `Properties of ${id}`);
      } catch (err) {
        const e = asBridgeError(err);
        return errorResult(e.code, e.message);
      }
    },
  );

  server.registerTool(
    "inspect_parent_chain",
    {
      title: "Widget parent chain",
      description: "Returns the ancestors of a widget node (from the node up to the root).",
      inputSchema: { id: z.string().describe("Widget node id (the valueId field of a node from inspect_widget_tree)"), sessionId },
    },
    async ({ id, sessionId: sid }) => {
      try {
        const session = manager.get(sid);
        const group = session.nextGroup("parents");
        const chain = await session.inspector.parentChain(id, group);
        return jsonResult(chain, `Parent chain of ${id}`);
      } catch (err) {
        const e = asBridgeError(err);
        return errorResult(e.code, e.message);
      }
    },
  );

  server.registerTool(
    "inspect_select",
    {
      title: "Select widget",
      description: "Programmatically selects a widget in the inspector (as if clicked in DevTools) so inspect_selected returns it.",
      inputSchema: { id: z.string().describe("Widget node id (the valueId field of a node from inspect_widget_tree)"), sessionId },
    },
    async ({ id, sessionId: sid }) => {
      try {
        const session = manager.get(sid);
        const group = session.nextGroup("select");
        const res = await session.inspector.selectById(id, group);
        return textResult(`Selected ${id}`, res);
      } catch (err) {
        const e = asBridgeError(err);
        return errorResult(e.code, e.message);
      }
    },
  );

  server.registerTool(
    "inspect_selected",
    {
      title: "Selected widget",
      description: "Returns the currently selected widget (summary and full variants).",
      inputSchema: { sessionId },
    },
    async ({ sessionId: sid }) => {
      try {
        const session = manager.get(sid);
        const group = session.nextGroup("selected");
        const summary = await session.inspector.selectedSummaryWidget(group);
        const full = await session.inspector.selectedWidget(group);
        return jsonResult({ summary, full }, "Selected widget");
      } catch (err) {
        const e = asBridgeError(err);
        return errorResult(e.code, e.message);
      }
    },
  );

  server.registerTool(
    "inspect_screenshot",
    {
      title: "Screenshot a widget",
      description:
        "Renders one widget (by inspector node id) to a PNG image and returns it as an image. Optional margin and pixel ratio.",
      inputSchema: {
        id: z.string().describe("Widget node id (the valueId field from inspect_widget_tree)"),
        margin: z.number().int().nonnegative().optional(),
        maxPixelRatio: z.number().positive().optional(),
        sessionId,
      },
    },
    async ({ id, margin, maxPixelRatio, sessionId: sid }) => {
      try {
        const session = manager.get(sid);
        const group = session.nextGroup("shot");
        const shot = await session.inspector.screenshot(id, { margin, maxPixelRatio });
        return imageResult(
          `Screenshot of ${id} (${shot.width}×${shot.height} @ ${shot.pixelRatio}x)`,
          { data: shot.data, mimeType: "image/png" },
          { id, width: shot.width, height: shot.height, pixelRatio: shot.pixelRatio },
        );
      } catch (err) {
        const e = asBridgeError(err);
        return errorResult(e.code, e.message);
      }
    },
  );

  server.registerTool(
    "inspect_layout_node",
    {
      title: "Layout Explorer node",
      description:
        "Returns the Layout Explorer data for a flex node (Row/Column): children, flex factors, fit and sizes, as DevTools shows it.",
      inputSchema: {
        id: z.string().describe("Widget node id (valueId from inspect_widget_tree)"),
        subtreeDepth: z.number().int().positive().optional(),
        sessionId,
      },
    },
    async ({ id, subtreeDepth, sessionId: sid }) => {
      try {
        const session = manager.get(sid);
        const group = session.nextGroup("layout");
        const data = await session.inspector.layoutExplorerNode(id, group, subtreeDepth ?? 2);
        return jsonResult(data, `Layout data for ${id}`);
      } catch (err) {
        const e = asBridgeError(err);
        return errorResult(e.code, e.message);
      }
    },
  );

  server.registerTool(
    "inspect_set_layout",
    {
      title: "Edit flex layout live",
      description:
        "Changes flex layout properties of a node at runtime (as the DevTools Layout Explorer does): fit, flex factor, main/cross axis alignment. Debug-only visual mutation; hot reload/restart restores the code defaults.",
      inputSchema: {
        id: z.string().describe("Widget node id (valueId from inspect_widget_tree)"),
        flexFit: z.enum(["tight", "loose"]).optional(),
        flexFactor: z.number().int().nullable().optional(),
        mainAxisAlignment: z.enum(["start", "end", "center", "spaceBetween", "spaceAround", "spaceEvenly"]).optional(),
        crossAxisAlignment: z.enum(["start", "end", "center", "stretch", "baseline"]).optional(),
        sessionId,
      },
    },
    async ({ id, flexFit, flexFactor, mainAxisAlignment, crossAxisAlignment, sessionId: sid }) => {
      try {
        const session = manager.get(sid);
        const applied: string[] = [];
        if (flexFit) {
          if (await session.inspector.setFlexFit(id, flexFit)) applied.push("flexFit");
        }
        if (flexFactor !== undefined) {
          if (await session.inspector.setFlexFactor(id, flexFactor)) applied.push("flexFactor");
        }
        if (mainAxisAlignment && crossAxisAlignment) {
          if (await session.inspector.setFlexProperties(id, mainAxisAlignment, crossAxisAlignment)) {
            applied.push("alignments");
          }
        } else if (mainAxisAlignment || crossAxisAlignment) {
          return errorResult("BAD_REQUEST", "mainAxisAlignment and crossAxisAlignment must be set together");
        }
        if (applied.length === 0) {
          return errorResult("UNSUPPORTED", "the node is not a flex child/container (no layout property was applied)");
        }
        return textResult(`Applied ${applied.join(", ")} to ${id}`, { id, applied });
      } catch (err) {
        const e = asBridgeError(err);
        return errorResult(e.code, e.message);
      }
    },
  );

  server.registerTool(
    "inspect_pub_roots",
    {
      title: "Pub root directories",
      description: "Returns the project source directories the inspector treats as user code.",
      inputSchema: { sessionId },
    },
    async ({ sessionId: sid }) => {
      try {
        const session = manager.get(sid);
        const dirs = await session.inspector.pubRootDirectories();
        return jsonResult(dirs, `${dirs.length} pub root director${dirs.length === 1 ? "y" : "ies"}`);
      } catch (err) {
        const e = asBridgeError(err);
        return errorResult(e.code, e.message);
      }
    },
  );

  server.registerTool(
    "inspect_set_pub_roots",
    {
      title: "Set pub root directories",
      description:
        "Sets the project source directories used to decide what counts as user code in the widget tree summary.",
      inputSchema: {
        dirs: z.array(z.string()).describe("Absolute directory paths"),
        add: z.boolean().optional().describe("Add to the current roots instead of replacing them"),
        sessionId,
      },
    },
    async ({ dirs, add, sessionId: sid }) => {
      try {
        const session = manager.get(sid);
        if (add) await session.inspector.addPubRootDirectories(dirs);
        else await session.inspector.setPubRootDirectories(dirs);
        return textResult(`${add ? "Added" : "Set"} pub root directories: ${dirs.join(", ")}`);
      } catch (err) {
        const e = asBridgeError(err);
        return errorResult(e.code, e.message);
      }
    },
  );

  server.registerTool(
    "inspect_creation_tracked",
    {
      title: "Widget creation tracking",
      description: "Reports whether the app was built with widget creation tracking (needed for source-location info in the inspector).",
      inputSchema: { sessionId },
    },
    async ({ sessionId: sid }) => {
      try {
        const session = manager.get(sid);
        const tracked = await session.inspector.creationTracked();
        return textResult(tracked ? "Widget creation is tracked" : "Widget creation is not tracked (run in debug mode)");
      } catch (err) {
        const e = asBridgeError(err);
        return errorResult(e.code, e.message);
      }
    },
  );

  server.registerTool(
    "inspect_dump",
    {
      title: "Framework tree dumps",
      description:
        "Prints a framework tree through its debug service extension: widget, render, layer, focus or semantics. Useful for layout problems where the widget tree is not enough.",
      inputSchema: {
        tree: z.enum(["widget", "render", "layer", "focus", "semantics"]).describe("Which tree to dump"),
        sessionId,
      },
    },
    async ({ tree, sessionId: sid }) => {
      try {
        const session = manager.get(sid);
        const vm = session.vmClient;
        const isolateId = await session.isolateId();
        const rpc = dumpRpc(tree);
        const res = await vm.call<Record<string, unknown>>(rpc, { isolateId });
        const output = res["result"] ?? res["data"] ?? res;
        return textResult(`Dumped the ${tree} tree via ${rpc}`, output);
      } catch (err) {
        const e = asBridgeError(err);
        return errorResult(e.code, e.message);
      }
    },
  );
}

function dumpRpc(tree: "widget" | "render" | "layer" | "focus" | "semantics"): string {
  switch (tree) {
    case "widget":
      return "ext.flutter.debugDumpApp";
    case "render":
      return "ext.flutter.debugDumpRenderTree";
    case "layer":
      return "ext.flutter.debugDumpLayerTree";
    case "focus":
      return "ext.flutter.debugDumpFocusTree";
    case "semantics":
      return "ext.flutter.debugDumpSemanticsTreeInTraversalOrder";
  }
}

function trimDepth(node: TreeNode, maxDepth: number, depth = 0): void {
  if (depth >= maxDepth) {
    delete node.children;
    return;
  }
  for (const child of node.children ?? []) trimDepth(child, maxDepth, depth + 1);
}

function matches(node: TreeNode, type?: string, text?: string): boolean {
  const typeHay = `${node.type ?? ""} ${node.name ?? ""}`.toLowerCase();
  const textHay = `${node.description ?? ""}`.toLowerCase();
  if (type && !typeHay.includes(type.toLowerCase())) return false;
  if (text && !textHay.includes(text.toLowerCase())) return false;
  return true;
}

function filterTree(node: TreeNode, predicate: (n: TreeNode) => boolean): TreeNode {
  const children = (node.children ?? []).map((c) => filterTree(c, predicate)).filter(Boolean) as TreeNode[];
  const keep = predicate(node) || children.length > 0;
  if (!keep) return { description: "<filtered>", children: [] };
  return { ...node, children };
}
