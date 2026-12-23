// Who sees a new thread when nobody chose.

import { describe, expect, it } from "vitest";
import { until } from "./helpers/fake-bb.ts";
import { team } from "./helpers/team.ts";

const UNSET = { defaultVisibility: "" };

describe("new threads", () => {
  it("are hidden when nobody chose", async () => {
    const made = await team();
    const [alice, bob] = await Promise.all([made.join("Alice", UNSET), made.join("Bob")]);
    const source = await alice.newThread("private by default");
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(bob.copy("private by default")).toBeNull();
    expect(((await alice.host.harness.behavior.callRpc("thread", { threadId: source })) as { visibility: string }).visibility).toBe("hidden");
  });

  it("shared by the old default stay shared after the update", async () => {
    const made = await team();
    const [alice, bob] = await Promise.all([made.join("Alice", UNSET), made.join("Bob")]);
    await alice.newThread("from before");
    // As if the version before had run: it had no mark, and its default was public.
    await alice.host.bb.storage.kv.delete("default-hidden");
    await alice.restart();
    await until("Bob's copy", () => bob.copy("from before"));
    const fresh = await alice.newThread("after the update");
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(bob.copy("after the update")).toBeNull();
    expect(((await alice.host.harness.behavior.callRpc("thread", { threadId: fresh })) as { visibility: string }).visibility).toBe("hidden");
  });

  it("follow what the user chose", async () => {
    const made = await team();
    const [alice, bob] = await Promise.all([made.join("Alice", { defaultVisibility: "read-only" }), made.join("Bob")]);
    await alice.newThread("read only");
    const copy = await until("Bob's copy", () => bob.copy("read only"));
    expect(copy).not.toBeNull();
  });
});
