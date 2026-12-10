import type { VmClient } from "./client.js";
import { BridgeError } from "../util/errors.js";

/**
 * Thin helpers over the VM object model: reference ids returned by the VM are
 * tracked per session so they can be released in bulk when a tool call's
 * output has been consumed.
 */
export class ObjectTracker {
  private readonly refs = new Map<string, Set<string>>();

  track(group: string, id: string): void {
    if (typeof id !== "string" || id.length === 0) return;
    let set = this.refs.get(group);
    if (!set) {
      set = new Set();
      this.refs.set(group, set);
    }
    set.add(id);
  }

  /** Collects every `id` field found in a VM response for a group. */
  trackDeep(group: string, value: unknown, depth = 0): void {
    if (depth > 30 || value === null || typeof value !== "object") return;
    if (Array.isArray(value)) {
      for (const v of value) this.trackDeep(group, v, depth + 1);
      return;
    }
    for (const [k, v] of Object.entries(value)) {
      if (k === "id" && typeof v === "string") this.track(group, v);
      else this.trackDeep(group, v, depth + 1);
    }
  }

  idsOf(group: string): string[] {
    return [...(this.refs.get(group) ?? [])];
  }

  groups(): string[] {
    return [...this.refs.keys()];
  }

  /** Drops a group's references without issuing any VM call. */
  forget(group: string): void {
    this.refs.delete(group);
  }

  /**
   * Releases a group. Inspector ids are disposed through the inspector
   * extension (the VM itself keeps the object while the group is alive);
   * plain VM object ids are released by simply dropping our reference.
   */
  async dispose(vm: VmClient, isolateId: string, group: string): Promise<{ disposed: number }> {
    const ids = this.idsOf(group);
    this.refs.delete(group);
    let disposed = 0;
    for (const id of ids) {
      if (id.startsWith("ext.flutter.inspector")) {
        try {
          await vm.call("ext.flutter.inspector.disposeId", {
            isolateId,
            arg0: id,
            arg1: group,
          });
          disposed++;
        } catch {
          // the group may already be gone after a hot restart
        }
      } else {
        disposed++;
      }
    }
    return { disposed };
  }
}

export interface IsolateSummary {
  id: string;
  name: string;
  isSystemIsolate: boolean;
  runnable?: boolean;
  pauseOnExit?: boolean;
}

export async function listIsolates(vm: VmClient): Promise<IsolateSummary[]> {
  const v = await vm.call<{ isolates?: Array<Record<string, unknown>> }>("getVM", {});
  const out: IsolateSummary[] = [];
  for (const iso of v.isolates ?? []) {
    out.push({
      id: String(iso["id"]),
      name: String(iso["name"] ?? ""),
      isSystemIsolate: Boolean(iso["isSystemIsolate"] ?? false),
      ...(iso["runnable"] !== undefined ? { runnable: Boolean(iso["runnable"]) } : {}),
      ...(iso["pauseOnExit"] !== undefined ? { pauseOnExit: Boolean(iso["pauseOnExit"]) } : {}),
    });
  }
  return out;
}

export async function mainIsolateId(vm: VmClient): Promise<string> {
  const isolates = await listIsolates(vm);
  const main = isolates.find((i) => !i.isSystemIsolate);
  if (!main) {
    throw new BridgeError("NOT_FOUND", "no main isolate is running (the app may have exited or not started yet)");
  }
  return main.id;
}
