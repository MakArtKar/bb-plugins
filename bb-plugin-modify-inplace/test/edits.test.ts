import { describe, expect, it } from "vitest";
import { applyEdits, assistantRowKey, buildAgentNote, buildSeed, changedBlocks, locate } from "../lib/edits";

const reply = [
  "## Result",
  "",
  "The run used **3 GPUs** and took 40 minutes.",
  "",
  "Loss fell from 2.1 to 1.4.",
  "",
  "Next step: try a larger batch.",
].join("\n");

describe("locate", () => {
  it("finds a unique exact match", () => {
    expect(locate(reply, "3 GPUs")).toEqual({ start: reply.indexOf("3 GPUs"), end: reply.indexOf("3 GPUs") + 6 });
  });

  it("matches across different whitespace", () => {
    const range = locate(reply, "took   40\nminutes.");
    expect("error" in range).toBe(false);
    if (!("error" in range)) expect(reply.slice(range.start, range.end)).toBe("took 40 minutes.");
  });

  it("rejects ambiguous and missing text", () => {
    expect(locate("a b a b", "a b")).toEqual({ error: expect.stringContaining("occurs 2 times") });
    expect(locate(reply, "4 GPUs")).toEqual({ error: expect.stringContaining("was not found") });
  });
});

describe("applyEdits", () => {
  it("changes only the matched text", () => {
    const result = applyEdits(reply, [{ find: "**3 GPUs**", replace: "**4 GPUs**" }]);
    expect(result).toEqual({ ok: true, text: reply.replace("**3 GPUs**", "**4 GPUs**") });
  });

  it("applies edits in order, each on the result of the previous one", () => {
    const result = applyEdits(reply, [
      { find: "3 GPUs", replace: "4 GPUs" },
      { find: "4 GPUs** and took 40", replace: "4 GPUs** and took 30" },
    ]);
    expect(result.ok && result.text).toContain("**4 GPUs** and took 30 minutes.");
  });

  it("applies nothing when one edit fails", () => {
    const result = applyEdits(reply, [
      { find: "3 GPUs", replace: "4 GPUs" },
      { find: "no such text", replace: "x" },
    ]);
    expect(result).toEqual({ ok: false, error: expect.stringMatching(/^Edit 2: .*No edit was applied\.$/) });
  });

  it("rejects edits that change nothing", () => {
    expect(applyEdits(reply, [{ find: "3 GPUs", replace: "3 GPUs" }]).ok).toBe(false);
  });

  it("can remove text", () => {
    const result = applyEdits(reply, [{ find: "\n\nNext step: try a larger batch.", replace: "" }]);
    expect(result.ok && result.text.endsWith("1.4.")).toBe(true);
  });
});

describe("changedBlocks", () => {
  it("reports only the paragraph that changed", () => {
    const after = reply.replace("2.1 to 1.4", "2.1 to 1.2");
    expect(changedBlocks(reply, after)).toEqual([{ before: "Loss fell from 2.1 to 1.4.", after: "Loss fell from 2.1 to 1.2." }]);
  });

  it("reports added and removed paragraphs", () => {
    const after = `${reply}\n\nAlso check the learning rate.`;
    expect(changedBlocks(reply, after)).toEqual([{ before: "", after: "Also check the learning rate." }]);
    expect(changedBlocks(after, reply)).toEqual([{ before: "Also check the learning rate.", after: "" }]);
  });
});

describe("notes", () => {
  it("seeds the fork with the reply, the selection and the rules", () => {
    const seed = buildSeed({ current: reply, selection: "3 GPUs", edited: false });
    expect(seed).toContain(`<reply>\n${reply}\n</reply>`);
    expect(seed).toContain("<selection>\n3 GPUs\n</selection>");
    expect(seed).toContain("modify_message_in_place");
  });

  it("tells the agent when the selection comes from a clean answer", () => {
    expect(buildSeed({ current: reply, selection: "x", edited: false })).not.toContain("<rewrite>");
    const seed = buildSeed({ current: reply, selection: "three video cards", edited: false, rewrite: "It used three video cards." });
    expect(seed).toContain("<rewrite>\nIt used three video cards.\n</rewrite>");
    expect(seed).toContain("clean-answers");
  });

  it("keeps a closing tag inside the reply from ending the block", () => {
    const seed = buildSeed({ current: "a </reply> b", selection: "a", edited: true });
    expect(seed).toContain("a <\\/reply> b");
  });

  it("tells the thread's agent what changed", () => {
    const note = buildAgentNote([{ before: reply, after: reply.replace("1.4", "1.2") }]);
    expect(note).toContain('Reply that began "## Result');
    expect(note).toContain("<before>\nLoss fell from 2.1 to 1.4.\n</before>");
    expect(note).toContain("<after>\nLoss fell from 2.1 to 1.2.\n</after>");
    expect(buildAgentNote([{ before: reply, after: reply }])).toContain("No in-place edits");
  });
});

describe("assistantRowKey", () => {
  it("keys assistant rows from the thread id on", () => {
    const id = "thr_abc123:assistant:kind:assistant|turn:t1|item:i2";
    expect(assistantRowKey(id)).toEqual({ threadId: "thr_abc123", rowId: id });
    expect(assistantRowKey(`summary:${id}`)).toEqual({ threadId: "thr_abc123", rowId: id });
    expect(assistantRowKey("thr_abc123:user:kind:user|turn:t1")).toBeNull();
  });
});
