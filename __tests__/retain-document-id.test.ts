/**
 * FOV-3468: one Hindsight document per low-level run, keyed on the session leaf
 * at agent_end, instead of `update_mode: append` to `session-<id>`.
 *
 * Unit cases for retainDocumentId (review conditions a–c), then one run through
 * a real pi session (harness) to check what the retain POST carries.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { createTestSession, type TestSession } from "@marcfargas/pi-test-harness";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { retainDocumentId } from "../index.ts";

const EXTENSION = path.resolve(__dirname, "../index.ts");
const RETAIN_BANK = "test-global";

describe("retainDocumentId", () => {
  it("(a) two runs under one user entry end on different leaves → two documents", () => {
    // run 1: user entry u1, ends on leaf a1; run 2 (retry/continuation) starts at a1, ends on a2
    const first = retainDocumentId("s1", "a1", "u0", undefined);
    const second = retainDocumentId("s1", "a2", "a1", "a1");
    expect(first).toEqual({ id: "turn-s1-a1" });
    expect(second).toEqual({ id: "turn-s1-a2" });
  });

  it("(b) no leaf id → timestamp fallback, flagged so the caller logs it", () => {
    expect(retainDocumentId("s1", null, "u0", undefined, 1234)).toEqual({ id: "turn-s1-t1234", fallback: true });
  });

  it("(c) a run that persisted nothing does not reuse the previous run's leaf", () => {
    // leaf unchanged since agent_start
    expect(retainDocumentId("s1", "a1", "a1", undefined).skip).toBeTruthy();
    // leaf equal to the last retained one (e.g. agent_start missed)
    expect(retainDocumentId("s1", "a1", undefined, "a1").skip).toBeTruthy();
  });

  it("forks: same leaf id in another session gives another document", () => {
    expect(retainDocumentId("s2", "a1", "u0", undefined).id).not.toBe(retainDocumentId("s1", "a1", "u0", undefined).id);
  });
});

// Same harness setup as retain-optout.test.ts
function patchSessionCompat(t: TestSession) {
  const rt = (t.session as any).modelRuntime;
  if (rt) {
    rt.getAuth = async () => ({ auth: { apiKey: "test-key" } });
    rt.hasConfiguredAuth = () => true;
    rt.isUsingOAuth = () => false;
  }
  const agent = (t.session as any).agent;
  if (agent && !("streamFn" in agent)) {
    Object.defineProperty(agent, "streamFn", {
      get: () => agent.streamFunction,
      set: (v) => { agent.streamFunction = v; },
      configurable: true,
    });
  }
}

describe("auto-retain document id through a pi session", () => {
  let t: TestSession;
  let tmpHome: string;
  let originalFetch: typeof globalThis.fetch;
  let originalHome: string;
  let posts: any[];

  beforeEach(() => {
    posts = [];
    originalFetch = globalThis.fetch;
    originalHome = process.env.HOME!;
    globalThis.fetch = vi.fn(async (input: any, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if ((init?.method || "GET") === "POST" && /\/banks\/[^/]+\/memories$/.test(url)) {
        posts.push(JSON.parse(init!.body as string));
      }
      if (url.includes("/recall")) return new Response(JSON.stringify({ results: [] }), { status: 200 });
      if (url.includes("/config")) {
        return new Response(JSON.stringify({ config: { retain_mission: null, observations_mission: null } }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as any;
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "retain-docid-test-"));
    process.env.HOME = tmpHome;
    delete process.env.HINDSIGHT_BANK_ID;
    delete process.env.HINDSIGHT_SCOPING;
    fs.mkdirSync(path.join(tmpHome, ".hindsight"), { recursive: true });
    fs.writeFileSync(
      path.join(tmpHome, ".hindsight", "config"),
      ['api_url = "http://localhost:19876"', 'api_key = "test-key"', `global_bank = "${RETAIN_BANK}"`].join("\n"),
    );
  });

  afterEach(() => {
    t?.dispose();
    globalThis.fetch = originalFetch;
    process.env.HOME = originalHome;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  });

  it("each run gets its own turn-<session>-<leaf> document, no append", async () => {
    t = await createTestSession({
      extensions: [EXTENSION],
      mockTools: { bash: "ok", read: "ok", write: "ok", edit: "ok" },
    });
    patchSessionCompat(t);

    await t.run({ prompt: "Remember that I always prefer tabs over spaces.", actions: [{ type: "say", text: "Tabs it is." }] });
    await t.run({ prompt: "Also remember that I deploy on Fridays.", actions: [{ type: "say", text: "Fridays, noted." }] });
    await new Promise((r) => setTimeout(r, 500));

    const items = posts.flatMap((b) => b.items);
    const ids = items.map((i) => i.document_id);
    const sid = (t.session as any).sessionManager.getSessionId();
    expect(ids.length).toBeGreaterThanOrEqual(2);
    for (const id of ids) expect(id).toMatch(new RegExp(`^turn-${sid}-[0-9a-f]{8}$`));
    expect(new Set(ids).size).toBe(ids.length);
    for (const i of items) expect(i.update_mode).toBeUndefined();
  });
});
