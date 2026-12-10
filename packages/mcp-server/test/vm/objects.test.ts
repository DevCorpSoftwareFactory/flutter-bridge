import { afterEach, describe, expect, it } from "vitest";
import { VmClient } from "../../src/vm/client.js";
import { ObjectTracker } from "../../src/vm/objects.js";
import { baseVmHandler, FakeVmService } from "../helpers/fake_vm.js";

let fake: FakeVmService | undefined;
let client: VmClient | undefined;

afterEach(async () => {
  await client?.close();
  await fake?.stop();
  client = undefined;
  fake = undefined;
});

describe("ObjectTracker", () => {
  it("disposes inspector groups with the disposeId arg0/arg1 parameters", async () => {
    fake = new FakeVmService(
      baseVmHandler({
        "ext.flutter.inspector.disposeId": () => ({ result: true }),
      }),
    );
    const uri = await fake.start();
    client = new VmClient(uri);
    await client.connect();

    const tracker = new ObjectTracker();
    tracker.track("props_1", "ext.flutter.inspector.widget/1");
    tracker.track("props_1", "objects/2");
    const result = await tracker.dispose(client, "isolates/1", "props_1");

    expect(result.disposed).toBe(2);
    const dispose = fake.calls.find((c) => c.method === "ext.flutter.inspector.disposeId");
    expect(dispose?.params).toMatchObject({
      isolateId: "isolates/1",
      arg0: "ext.flutter.inspector.widget/1",
      arg1: "props_1",
    });
    expect(dispose?.params["objectId"]).toBeUndefined();
    expect(dispose?.params["objectGroup"]).toBeUndefined();
  });

  it("returns disposeId failures instead of swallowing them", async () => {
    fake = new FakeVmService(
      baseVmHandler({
        "ext.flutter.inspector.disposeId": () => {
          throw new Error("already disposed");
        },
      }),
    );
    const uri = await fake.start();
    client = new VmClient(uri);
    await client.connect();

    const tracker = new ObjectTracker();
    tracker.track("props_1", "ext.flutter.inspector.widget/1");
    tracker.track("props_1", "objects/2");
    const result = await tracker.dispose(client, "isolates/1", "props_1");

    expect(result.disposed).toBe(1);
    expect(result.failed).toHaveLength(1);
    expect(result.failed[0]!.id).toBe("ext.flutter.inspector.widget/1");
    expect(result.failed[0]!.error).toContain("already disposed");
    expect(tracker.idsOf("props_1")).toEqual([]);
  });
});
