import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AcpClient } from "../src/acp";
import { calls, collect, fakeConfig, fakeCtx, input, noTools } from "./helpers";

const noop = () => {};
const fakeCtxLog = { debug: noop, info: noop, warn: noop, error: noop };
const disposers: (() => Promise<void>)[] = [];
afterAll(async () => {
  for (const d of disposers) await d();
});

test("the manifest requires the transport so ctx.http.url is set before activate", () => {
  const manifest = JSON.parse(readFileSync(join(import.meta.dir, "..", "manifest.json"), "utf8"));
  expect(manifest.optionalRequires).toContain("transport@1");
});

function setup(extra = {}, blobs: Record<string, string> = {}) {
  const { cfg, logFile } = fakeConfig(extra);
  const h = fakeCtx(cfg, blobs);
  disposers.push(h.dispose);
  const open = (o: { resumeId?: string; model?: string; effort?: string; fast?: boolean } = {}) =>
    h.provider.open({
      sessionId: "s1",
      cwd: "/x",
      model: "",
      tools: noTools,
      signal: new AbortController().signal,
      ...o,
    });
  return { ...h, cfg, logFile, open };
}

test("open, prompt maps events, setModel", async () => {
  const { open, state, logFile } = setup();
  const s = await open({ model: "swe-2" });
  expect(state["s1:devin-cli"]).toEqual({ resumeId: s.resumeId });
  const events = await collect(s.prompt(input("ping"), new AbortController().signal));
  expect(events.map((e) => e.type)).toEqual([
    "reasoning-delta",
    "tool-start",
    "tool-update",
    "tool-update",
    "tool-update",
    "tool-end",
    "usage",
    "text-delta",
    "usage",
    "finish",
  ]);
  expect(events.find((e) => e.type === "tool-end")).toMatchObject({ callId: "c1", exitCode: 0 });
  expect(events.at(-2)).toEqual({ type: "usage", contextTokens: 1234, inputTokens: 10, outputTokens: 5 });
  expect(events.at(-1)).toEqual({ type: "finish", reason: "stop" });
  await s.setModel?.("gpt-x", { effort: "high", fast: true });
  const c = calls(logFile);
  expect(c.find((x) => x.method === "session/new")?.params).toEqual({
    cwd: "/x",
    mcpServers: [
      expect.objectContaining({
        type: "http",
        name: "valet",
        url: "http://127.0.0.1:7437/plugins/valet-devin/mcp/s1",
      }),
    ],
  });
  expect(c.find((x) => x.method === "session/set_mode")?.params.modeId).toBe("accept-edits");
  expect(c.filter((x) => x.method === "session/set_config_option").map((x) => x.params.value)).toEqual([
    "swe-2-high",
    "gpt-x",
    "high",
    "fast",
  ]);
  const unavailable: unknown = await s.setModel?.("nope", {}).catch((error: unknown) => error);
  expect(unavailable).toBeInstanceOf(Error);
  expect(unavailable).toHaveProperty("message", 'model "nope" is not available in devin acp');
  await s.close();
});
test("resume swallows replay; failed load reseeds", async () => {
  const { open } = setup({ permissionMode: "plan" });
  const first = await open();
  const resumed = await open({ resumeId: first.resumeId });
  expect(resumed.resumeId).toBe(first.resumeId);
  expect((resumed as { reseeded?: boolean }).reseeded).toBe(false);
  const events = await collect(resumed.prompt(input("hi"), new AbortController().signal));
  expect(events.some((e) => e.type === "text-delta" && e.text === "REPLAYED")).toBe(false);
  const fresh = await open({ resumeId: "gone" });
  expect(fresh.resumeId).not.toBe("gone");
  expect((fresh as { reseeded?: boolean }).reseeded).toBe(true);
});

test("permission policy", async () => {
  const text = async (extra: object) => {
    const s = await setup(extra).open();
    const ev = await collect(s.prompt(input("perm"), new AbortController().signal));
    return ev.find((e) => e.type === "text-delta");
  };
  expect(await text({})).toMatchObject({ text: "permission:a" });
  expect(await text({ denyKinds: ["execute"] })).toMatchObject({ text: "permission:r" });
});

test("cancel", async () => {
  const s = await setup().open();
  const ac = new AbortController();
  const p = collect(s.prompt(input("slow"), ac.signal));
  await Bun.sleep(200);
  ac.abort();
  expect((await p).at(-1)).toEqual({ type: "finish", reason: "cancelled" });
});

test("process exit fails prompt, then restarts with reload", async () => {
  const { open, logFile } = setup();
  const s = await open();
  const events = await collect(s.prompt(input("crash"), new AbortController().signal));
  expect(events.at(-1)).toMatchObject({ type: "finish", reason: "error" });
  const again = await collect(s.prompt(input("ping"), new AbortController().signal));
  expect(again.at(-1)).toEqual({ type: "finish", reason: "stop" });
  expect(calls(logFile).filter((x) => x.method === "session/load")).toHaveLength(1);
}, 15_000);

test("a session lost with its child is replaced, stored, and the next turn sends valet's reseed", async () => {
  const { open, logFile, state } = setup();
  const s = await open();
  const before = s.resumeId;
  await collect(s.prompt({ ...input("ping"), preamble: "persona" }, new AbortController().signal));
  const crashed = await collect(s.prompt(input("crash and forget"), new AbortController().signal));
  expect(crashed.at(-1)).toMatchObject({ type: "finish", reason: "error" });
  const broken = await collect(
    s.prompt(
      {
        ...input("hello"),
        reseed: async () => [{ type: "image", mime: "image/png", blobId: "missing" }],
      },
      new AbortController().signal,
    ),
  );
  expect(broken.at(-1)).toMatchObject({ type: "finish", reason: "error" });
  const reseed = async () => input("ping, with history").content;
  const events = await collect(s.prompt({ ...input("hello"), reseed }, new AbortController().signal));
  expect(events.at(-1)).toEqual({ type: "finish", reason: "stop" });
  expect(s.resumeId).not.toBe(before);
  expect(state["s1:devin-cli"]).toEqual({ resumeId: s.resumeId });
  const workspaceCalls = calls(logFile).filter((x) => ["session/new", "session/load"].includes(x.method));
  expect(workspaceCalls.map((x) => x.params.cwd)).toEqual(["/x", "/x", "/x"]);
  const prompts = calls(logFile).filter((x) => x.method === "session/prompt");
  expect(((prompts.at(-1)?.params.prompt ?? []) as { text: string }[]).map((b) => b.text)).toEqual([
    "persona",
    "ping, with history",
  ]);
}, 15_000);

test("stop carries partial tool output into the next prompt", async () => {
  const { open, logFile } = setup();
  const s = await open();
  const ac = new AbortController();
  const p = collect(s.prompt(input("partial"), ac.signal));
  await Bun.sleep(300);
  ac.abort();
  const events = await p;
  expect(
    events.filter((e) => e.type === "tool-update").map((e) => (e as { outputDelta?: string }).outputDelta),
  ).toEqual([
    "tick1\n",
    undefined,
    "tick2\n",
    undefined,
    "\nCanceled due to user interrupt",
    "\ntick1\ntick2\n",
  ]);
  expect(events.filter((e) => e.type === "tool-end")).toEqual([
    {
      type: "tool-end",
      callId: "p1",
      status: "error",
      output: "tick1\ntick2\n\nCanceled due to user interrupt",
    },
    {
      type: "tool-end",
      callId: "p1",
      status: "done",
      output: "tick1\ntick2\n\nCanceled due to user interrupt\ntick1\ntick2\n",
    },
  ]);
  await collect(s.prompt(input("ping"), new AbortController().signal));
  await collect(s.prompt(input("ping"), new AbortController().signal));
  const sent = calls(logFile)
    .filter((x) => x.method === "session/prompt")
    .map((x) => (x.params.prompt as { text: string }[]).map((b) => b.text));
  expect(sent[1]?.[0]).toBe(
    "[The previous turn was stopped by the user. Partial output of the interrupted tool call(s) so far:\nSleep:\ntick1\ntick2\n\nCanceled due to user interrupt\ntick1\ntick2\n]",
  );
  expect(sent[1]?.[0]).toContain("tick2");
  expect(sent[1]?.[1]).toBe("ping");
  expect(sent[2]).toEqual(["ping"]);
});

test("compaction surfaces a marker event and info log", async () => {
  const { open, logs } = setup();
  const s = await open();
  const events = await collect(s.prompt(input("compact"), new AbortController().signal));
  expect(events.slice(0, 4)).toEqual([
    { type: "usage", contextTokens: 212200 },
    { type: "compaction-start" },
    { type: "compaction-end", status: "completed" },
    { type: "usage", contextTokens: 83500 },
  ]);
  expect(logs).toContainEqual({
    level: "info",
    msg: "devin cli compacted the context",
    data: { from: 212200, to: 83500 },
  });
  expect(logs).toContainEqual({
    level: "debug",
    msg: "acp update title",
    data: { update: "session_info_update", title: "fake session" },
  });
});

test("preamble file sections are sent as separate blocks", async () => {
  const { open, logFile } = setup();
  const s = await open();
  await collect(
    s.prompt(
      { ...input("go"), preamble: "context\n## a.ts\nfoo\n## b.ts\nbar" },
      new AbortController().signal,
    ),
  );
  const sent = calls(logFile)
    .filter((x) => x.method === "session/prompt")
    .map((x) => (x.params.prompt as { text: string }[]).map((b) => b.text));
  expect(sent.at(-1)).toEqual(["context", "## a.ts\nfoo", "## b.ts\nbar", "go"]);
});

test("image content is sent as an ACP image block with the blob's bytes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "blob-"));
  const path = join(dir, "pic.png");
  await Bun.write(path, new Uint8Array([1, 2, 3]));
  const { open, logFile } = setup({}, { blb_1: path });
  const s = await open();
  const events = await collect(
    s.prompt(
      {
        content: [
          { type: "text", text: "see" },
          { type: "image", mime: "image/png", blobId: "blb_1" },
        ],
      },
      new AbortController().signal,
    ),
  );
  expect(events.at(-1)).toEqual({ type: "finish", reason: "stop" });
  const sent = calls(logFile).filter((x) => x.method === "session/prompt");
  expect(sent.at(-1)?.params.prompt).toEqual([
    { type: "text", text: "see" },
    { type: "image", mimeType: "image/png", data: "AQID" },
  ]);
});

test("an unreadable image fails the prompt instead of dropping it", async () => {
  const s = await setup().open();
  const events = await collect(
    s.prompt(
      { content: [{ type: "image", mime: "image/png", blobId: "blb_missing" }] },
      new AbortController().signal,
    ),
  );
  expect(events).toEqual([{ type: "finish", reason: "error", error: 'unknown blob "blb_missing"' }]);
});

test("rpc errors carry data", async () => {
  const { cfg } = fakeConfig();
  const client = new AcpClient({ command: cfg.command as string[], denyKinds: [], log: fakeCtxLog });
  disposers.push(async () => client.dispose());
  const { sessionId } = await client.request("session/new", { cwd: "/tmp", mcpServers: [] });
  const error: unknown = await client
    .request("session/set_config_option", { sessionId, configId: "model", value: "x" })
    .catch((error: unknown) => error);
  expect(error).toBeInstanceOf(Error);
  expect(error).toHaveProperty("message", "Invalid params: Invalid value 'x' for config option 'model'");
});

test("a reloaded permissionMode applies to the next session; spawn settings are refused before the save", async () => {
  const { cfg, ctx, reconfigure, open, logFile } = setup();
  await reconfigure({ ...cfg, permissionMode: "plan" });
  await open();
  const c = calls(logFile);
  expect(c.find((x) => x.method === "session/set_mode")?.params.modeId).toBe("plan");
  await expect(reconfigure({ ...cfg, permissionMode: "plan", denyKinds: ["execute"] })).rejects.toThrow(
    "set them in the config file and restart",
  );
  expect(ctx.config.denyKinds).toEqual(cfg.denyKinds);
  // The refused save left nothing behind, so a later unrelated save goes through.
  await reconfigure({ ...cfg, permissionMode: "accept-edits" });
  expect(ctx.config.permissionMode).toBe("accept-edits");
});

test("/compact is a turn that reports the compaction start and end", async () => {
  const { open } = setup();
  const s = await open();
  if (!s.compact) throw new Error("devin session should support compact");
  const events = await collect(s.compact("keep the todo list", new AbortController().signal));
  expect(events).toContainEqual({ type: "compaction-start" });
  expect(events).toContainEqual({ type: "compaction-end", status: "completed" });
  expect(events.at(-1)).toEqual({ type: "finish", reason: "stop" });
});

test("utility completes in a throwaway plan-mode session on the Utility model", async () => {
  const { provider, logFile } = setup({ utilityModel: { model: "swe-2" } });
  expect(provider.utility?.model()).toBe("swe-2");
  const out = await provider.utility?.complete(
    { system: "Say pong.", prompt: "ping" },
    new AbortController().signal,
  );
  expect(out).toBe("pong");
  const c = calls(logFile);
  expect(c.find((x) => x.method === "session/set_mode")?.params.modeId).toBe("plan");
  const sent = c.find((x) => x.method === "session/prompt")?.params.prompt as { text: string }[];
  expect(sent[0]?.text).toContain("Say pong.");
  expect(sent[0]?.text).toContain("ping");
});

test("utility is off for an empty model and defaults to Haiku", async () => {
  const off = setup({ utilityModel: { model: "" } }).provider.utility;
  expect(off?.model()).toBeUndefined();
  await expect(off?.complete({ system: "s", prompt: "p" }, new AbortController().signal)).rejects.toThrow(
    "no utility model",
  );
  expect(setup().provider.utility?.model()).toBe("claude-haiku-5-5");
});

test("utility rejects when the model is unavailable", async () => {
  const { provider } = setup({ utilityModel: { model: "nope" } });
  await expect(
    provider.utility?.complete({ system: "s", prompt: "p" }, new AbortController().signal),
  ).rejects.toThrow('model "nope" is not available');
});

test("the provider names the Devin logo for UIs", () => {
  expect((setup().provider as { icon?: string }).icon).toBe("devin");
});

test("elicitation/create becomes an input interaction and accept carries the form values", async () => {
  const { open } = setup();
  const s = await open();
  const events: import("@valethq/sdk").AgentEvent[] = [];
  for await (const e of s.prompt(input("elicit"), new AbortController().signal)) {
    if (e.type === "interaction") void e.respond({ type: "values", values: { runner: "arm64" } });
    events.push(e);
  }
  const ix = events.find((e) => e.type === "interaction");
  if (ix?.type !== "interaction") throw new Error("expected an interaction");
  expect(ix.request).toMatchObject({
    kind: "input",
    title: "Which runner?",
    callId: "t9",
    inputSchema: { type: "object" },
    options: [{ id: "deny", label: "Decline", tone: "deny" }],
  });
  expect(events.some((e) => e.type === "text-delta" && e.text === "elicitation:accept")).toBe(true);
});

test("a declined elicitation answers decline", async () => {
  const { open } = setup();
  const s = await open();
  const events: import("@valethq/sdk").AgentEvent[] = [];
  for await (const e of s.prompt(input("elicit"), new AbortController().signal)) {
    if (e.type === "interaction") void e.respond({ type: "option", optionId: "deny" });
    events.push(e);
  }
  expect(events.some((e) => e.type === "text-delta" && e.text === "elicitation:decline")).toBe(true);
});
