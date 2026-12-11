import type { VmClient } from "../vm/client.js";
import type { ObjectTracker } from "../vm/objects.js";
import { BridgeError } from "../util/errors.js";

/** Removes `children` recursively, keeping every other field intact. */
function stripChildren(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripChildren);
  if (typeof value === "object" && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      if (key === "children") continue;
      out[key] = stripChildren(item);
    }
    return out;
  }
  return value;
}

export interface InspectorNode {
  description?: string;
  type?: string;
  name?: string;
  id?: string;
  valueId?: string;
  children?: InspectorNode[];
  [key: string]: unknown;
}

/**
 * Client for the Flutter framework's inspector service extensions
 * (ext.flutter.inspector.*).
 *
 * The inspector registers three kinds of extensions (verified in
 * widget_inspector.dart):
 *  - positional by convention: `arg` + `objectGroup` (getChildren, getProperties…)
 *  - varargs: `arg0`, `arg1`, … (pub root directories)
 *  - named maps: `groupName`, `objectGroup`, `arg`, `subtreeDepth`, `id`…
 * Getting these names wrong fails silently or with an RPC error, so each call
 * below mirrors the registration exactly.
 */
export class InspectorClient {
  constructor(
    private readonly vm: VmClient,
    private readonly objects: ObjectTracker,
    private readonly isolate: () => Promise<string>,
  ) {}

  private async call<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const isolateId = await this.isolate();
    return this.vm.call<T>(`ext.flutter.inspector.${method}`, { isolateId, ...params });
  }

  private parseJsonField<T>(result: Record<string, unknown>): T {
    const raw = result["result"] ?? result;
    if (typeof raw === "string") {
      try {
        return JSON.parse(raw) as T;
      } catch (err) {
        throw new BridgeError("INTERNAL", `inspector returned non-JSON result: ${String(err)}`);
      }
    }
    return raw as T;
  }

  private track<T>(group: string, value: T): T {
    this.objects.trackDeep(group, value);
    return value;
  }

  /** getRootWidgetSummaryTree (objectGroup) or the previews variant (groupName). */
  async rootSummaryTree(group: string, withPreviews = false): Promise<unknown> {
    if (withPreviews) {
      const res = await this.call("getRootWidgetSummaryTreeWithPreviews", { groupName: group });
      return this.track(group, this.parseJsonField(res));
    }
    const res = await this.call("getRootWidgetSummaryTree", { objectGroup: group });
    return this.track(group, this.parseJsonField(res));
  }

  async rootWidget(group: string): Promise<unknown> {
    const res = await this.call("getRootWidget", { objectGroup: group });
    return this.track(group, this.parseJsonField(res));
  }

  async rootWidgetTree(
    group: string,
    options: { isSummaryTree?: boolean; withPreviews?: boolean; fullDetails?: boolean } = {},
  ): Promise<unknown> {
    const res = await this.call("getRootWidgetTree", {
      groupName: group,
      isSummaryTree: String(options.isSummaryTree ?? true),
      withPreviews: String(options.withPreviews ?? false),
      fullDetails: String(options.fullDetails ?? true),
    });
    return this.track(group, this.parseJsonField(res));
  }

  async detailsSubtree(id: string, group: string, subtreeDepth = 2): Promise<unknown> {
    const res = await this.call("getDetailsSubtree", {
      arg: id,
      objectGroup: group,
      subtreeDepth: String(subtreeDepth),
    });
    return this.track(group, this.parseJsonField(res));
  }

  async children(id: string, group: string, summary = true): Promise<unknown> {
    // The plain getChildren extension expects a DiagnosticsNode id, which the
    // serialized tree does not expose (nodes carry valueId). The summary
    // variant accepts the same valueId and is what inspector clients use.
    const res = await this.call(summary ? "getChildrenSummaryTree" : "getChildrenDetailsSubtree", {
      arg: id,
      objectGroup: group,
    });
    return this.track(group, this.parseJsonField(res));
  }

  async childrenDetails(id: string, group: string): Promise<unknown> {
    const res = await this.call("getChildrenDetailsSubtree", { arg: id, objectGroup: group });
    return this.track(group, this.parseJsonField(res));
  }

  async parentChain(id: string, group: string, includeChildren = false): Promise<unknown> {
    const res = await this.call("getParentChain", { arg: id, objectGroup: group });
    const chain = this.parseJsonField(res);
    return this.track(group, includeChildren ? chain : stripChildren(chain));
  }

  async properties(id: string, group: string): Promise<unknown> {
    const res = await this.call("getProperties", { arg: id, objectGroup: group });
    return this.track(group, this.parseJsonField(res));
  }

  async selectById(id: string, group: string): Promise<unknown> {
    return this.call("setSelectionById", { arg: id, objectGroup: group });
  }

  async selectedWidget(group: string, includeChildren = false): Promise<unknown> {
    const res = await this.call("getSelectedWidget", { objectGroup: group });
    const node = this.parseJsonField(res);
    return includeChildren ? node : stripChildren(node);
  }

  async selectedSummaryWidget(group: string): Promise<unknown> {
    const res = await this.call("getSelectedSummaryWidget", { objectGroup: group });
    return this.parseJsonField(res);
  }

  /**
   * Screenshot of one render object. The extension takes `id`, `width`,
   * `height`, `margin`, `maxPixelRatio` and `debugPaint`, and returns
   * `{ result: <base64 png> }` (null when the node cannot be painted).
   */
  async screenshot(
    id: string,
    options: { margin?: number; maxPixelRatio?: number } = {},
  ): Promise<{ data: string; width: number; height: number; pixelRatio: number }> {
    const maxPixelRatio = options.maxPixelRatio ?? 1.0;
    const res = await this.call<Record<string, unknown>>("screenshot", {
      id,
      width: "100000",
      height: "100000",
      margin: String(options.margin ?? 0),
      maxPixelRatio: String(maxPixelRatio),
      debugPaint: "false",
    });
    const data = res["result"];
    if (typeof data !== "string" || data.length === 0) {
      throw new BridgeError(
        "UNSUPPORTED",
        "the inspector could not capture this node (it must be a laid-out render object; use bridge_screen_capture for the whole viewport)",
      );
    }
    const png = Buffer.from(data, "base64");
    // PNG IHDR: width and height are big-endian uint32 at offsets 16 and 20.
    const width = png.length >= 24 ? png.readUInt32BE(16) : 0;
    const height = png.length >= 24 ? png.readUInt32BE(20) : 0;
    return { data, width, height, pixelRatio: maxPixelRatio };
  }

  /** Layout Explorer data for a node (Row/Column children with flex info). */
  async layoutExplorerNode(id: string, group: string, subtreeDepth = 2): Promise<unknown> {
    const res = await this.call("getLayoutExplorerNode", {
      id,
      groupName: group,
      subtreeDepth: String(subtreeDepth),
    });
    return this.track(group, this.parseJsonField(res));
  }

  async setFlexFit(id: string, fit: "tight" | "loose"): Promise<boolean> {
    const res = await this.call<Record<string, unknown>>("setFlexFit", { id, flexFit: `FlexFit.${fit}` });
    return res["result"] === true;
  }

  async setFlexFactor(id: string, factor: number | null): Promise<boolean> {
    const res = await this.call<Record<string, unknown>>("setFlexFactor", {
      id,
      flexFactor: factor === null ? "null" : String(factor),
    });
    return res["result"] === true;
  }

  async setFlexProperties(
    id: string,
    mainAxisAlignment: string,
    crossAxisAlignment: string,
  ): Promise<boolean> {
    const res = await this.call<Record<string, unknown>>("setFlexProperties", {
      id,
      mainAxisAlignment: `MainAxisAlignment.${mainAxisAlignment}`,
      crossAxisAlignment: `CrossAxisAlignment.${crossAxisAlignment}`,
    });
    return res["result"] === true;
  }

  async setPubRootDirectories(dirs: string[]): Promise<void> {
    const params: Record<string, string> = {};
    dirs.forEach((dir, i) => (params[`arg${i}`] = dir));
    await this.call("setPubRootDirectories", params);
  }

  async addPubRootDirectories(dirs: string[]): Promise<void> {
    const params: Record<string, string> = {};
    dirs.forEach((dir, i) => (params[`arg${i}`] = dir));
    await this.call("addPubRootDirectories", params);
  }

  async pubRootDirectories(): Promise<string[]> {
    const res = await this.call<Record<string, unknown>>("getPubRootDirectories", {});
    const value = res["result"] ?? res;
    return Array.isArray(value) ? value.map(String) : [];
  }

  async creationTracked(): Promise<boolean> {
    const res = await this.call<Record<string, unknown>>("isWidgetCreationTracked", {});
    return res["result"] === true || res["result"] === "true";
  }

  async disposeId(id: string, group: string): Promise<void> {
    await this.call("disposeId", { arg0: id, arg1: group });
  }
}
