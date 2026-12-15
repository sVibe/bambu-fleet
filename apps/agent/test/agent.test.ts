import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IngestEvent, IngestEventOf, PrinterLiveState } from "@fleet/shared";
import { ingestBatchSchema } from "@fleet/shared";
import { buildSample3mf } from "@fleet/threemf/testing";
import { afterEach, describe, expect, it } from "vitest";
import { Agent } from "../src/agent.ts";
import type { CloudSender, SendResult } from "../src/cloud.ts";
import { buildDemoSession } from "../src/demo.ts";
import { LocalDirFetcher } from "../src/fetchers/localDir.ts";
import type { Logger } from "../src/log.ts";
import { ReplaySource } from "../src/sources/replay.ts";
import { AgentStore, type JobFacts } from "../src/store.ts";

const quiet: Logger = { debug() {}, info() {}, warn() {}, error() {} };

class FakeSender implements CloudSender {
  events: IngestEvent[] = [];
  states: PrinterLiveState[] = [];
  failNext = 0;
  async sendEvents(events: IngestEvent[]): Promise<SendResult> {
    if (this.failNext > 0) {
      this.failNext--;
      return { ok: false, status: 503, error: "down" };
    }
    // Whatever the agent sends must pass the cloud's schema.
    ingestBatchSchema.parse({ agentVersion: "test", events });
    this.events.push(...events);
    return { ok: true };
  }
  stateBody: unknown;
  async sendStates(states: PrinterLiveState[]): Promise<SendResult> {
    this.states.push(...states);
    return { ok: true, body: this.stateBody };
  }
}

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function replayDemo(sender = new FakeSender(), log: Logger = quiet, statusFile?: string) {
  const { session, files } = buildDemoSession();
  const dir = mkdtempSync(join(tmpdir(), "fleet-agent-"));
  dirs.push(dir);
  for (const [name, bytes] of Object.entries(files)) writeFileSync(join(dir, name), bytes);

  const start = 1_760_000_000_000;
  let clock = start;
  const source = new ReplaySource(session, Number.POSITIVE_INFINITY, start);
  const store = new AgentStore(":memory:");
  let n = 0;
  const agent = new Agent({
    printers: source.printers,
    source,
    fetcher: new LocalDirFetcher(dir),
    store,
    sender,
    log,
    now: () => clock,
    newId: () => `id${String(++n).padStart(4, "0")}`,
    analysisDelayMs: 0,
    timers: false,
    statusFile,
  });
  agent.start();
  await source.done;
  clock = start + 60_000;
  return { agent, store, sender, start };
}

describe("Agent status file", () => {
  it("records successful and failed deliveries for the service watchdog", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fleet-status-"));
    dirs.push(dir);
    const file = join(dir, "status.json");
    const sender = new FakeSender();
    const { agent, start } = await replayDemo(sender, quiet, file);
    const read = () => JSON.parse(readFileSync(file, "utf8"));
    expect(read()).toMatchObject({ pid: process.pid, startedAt: start, lastPushOkAt: null });

    await agent.flushLive();
    expect(read()).toMatchObject({ lastPushOkAt: start + 60_000, printersKnown: 3 });

    sender.sendStates = async () => ({ ok: false, status: 0, error: "fetch failed" });
    agent.heartbeat();
    await agent.flushLive();
    expect(read().lastPushError).toMatchObject({ status: 0, error: "fetch failed" });
  });
});

describe("Agent live state feedback", () => {
  it("warns when the dashboard rejects printers or its clock differs, at most every ten minutes", async () => {
    const warnings: string[] = [];
    const log: Logger = { ...quiet, warn: (msg) => warnings.push(msg) };
    const sender = new FakeSender();
    const { agent, start } = await replayDemo(sender, log);
    sender.stateBody = { accepted: 2, rejected: ["01P00A000000001"], serverNow: start + 60_000 - 5 * 60_000 };
    await agent.flushLive();
    expect(warnings).toEqual([
      "live state rejected by the dashboard",
      "this machine's clock differs from the dashboard's",
    ]);
    agent.heartbeat();
    await agent.flushLive();
    expect(warnings).toHaveLength(2);
  });
});

describe("Agent replay of the demo session", () => {
  it("emits hello, start, analysis and end events for each printer", async () => {
    const { agent, sender, store } = await replayDemo();
    await agent.runAnalyses();
    await agent.flushOutbox();
    await agent.flushLive();

    expect(store.pendingCount()).toBe(0);
    const byType = (t: IngestEvent["type"]) => sender.events.filter((e) => e.type === t);
    expect(byType("printer.hello").map((e) => e.serial)).toHaveLength(3);

    const started = byType("job.started") as IngestEventOf<"job.started">[];
    expect(started.map((e) => e.name).sort()).toEqual(["Bracket set", "Lid batch", "Spacer test"]);

    const ended = byType("job.ended") as IngestEventOf<"job.ended">[];
    const statusByJob = Object.fromEntries(
      ended.map((e) => [started.find((s) => s.jobId === e.jobId)?.name, e.status]),
    );
    expect(statusByJob).toEqual({
      "Bracket set": "finished",
      "Lid batch": "failed",
      "Spacer test": "cancelled",
    });

    const analyses = byType("job.analysis") as IngestEventOf<"job.analysis">[];
    expect(analyses).toHaveLength(2);
    const bracket = analyses.find((a) => a.analysis.fileName === "Bracket set.gcode.3mf")?.analysis;
    expect(bracket?.attribution).toBe("gcode");
    expect(bracket?.parts.map((p) => [p.name, p.weightG])).toEqual([
      ["Bracket", 24],
      ["Bracket", 24],
      ["Clip", 14.4],
    ]);
    expect(bracket?.fileMd5).toMatch(/^[0-9a-f]{32}$/);

    // Live state reflects the end of the session.
    const last = new Map(sender.states.map((s) => [s.serial, s]));
    expect(last.get("01P00A000000001")?.gcodeState).toBe("FINISH");
    expect(last.get("00M00A000000002")).toMatchObject({ gcodeState: "FAILED", printError: 0x07008011 });
    expect(last.get("03919A000000003")?.gcodeState).toBe("IDLE");
  });

  it("keeps events in the outbox until the cloud accepts them", async () => {
    const sender = new FakeSender();
    sender.failNext = 1;
    const { agent, store, start } = await replayDemo(sender);
    await agent.flushOutbox();
    expect(sender.events).toHaveLength(0);
    const queued = store.pendingCount();
    expect(queued).toBeGreaterThan(0);
    // Retries are scheduled with backoff; once due they go through.
    expect(store.dueEvents(start + 60_000, 100)).toHaveLength(0);
    expect(store.dueEvents(start + 70_000, 100).length).toBe(Math.min(queued, 100));
  });
});

describe("Agent job facts", () => {
  function setup(layersInFile: number) {
    const dir = mkdtempSync(join(tmpdir(), "fleet-facts-"));
    dirs.push(dir);
    const path = join(dir, "x.gcode.3mf");
    writeFileSync(path, buildSample3mf({ layers: layersInFile }));
    let clock = 1_760_000_000_000;
    let n = 0;
    const requests: Array<{ facts?: JobFacts; active: boolean }> = [];
    const store = new AgentStore(":memory:");
    const sender = new FakeSender();
    const agent = new Agent({
      printers: [{ serial: "SN123", name: "H2S", model: "H2S" }],
      source: { start() {}, async stop() {} },
      fetcher: {
        async fetch(request, active) {
          requests.push({ facts: request.facts, active });
          if (!request.facts && active) return "wait";
          return { path, fileName: "x.gcode.3mf", md5: "0".repeat(32), cleanup: async () => {} };
        },
      },
      store,
      sender,
      log: quiet,
      now: () => clock,
      newId: () => `id${++n}`,
      analysisDelayMs: 0,
      timers: false,
    });
    agent.start();
    const report = (print: Record<string, unknown>) => agent.handleReport("SN123", { print }, clock);
    const analyze = async (afterMs: number) => {
      clock += afterMs;
      await agent.runAnalyses();
      await agent.flushOutbox();
      return sender.events.filter((e) => e.type === "job.analysis").length;
    };
    return { report, analyze, requests, store, tick: (ms: number) => (clock += ms) };
  }
  // The previous job's layers linger in the first reports of a new one.
  const starting = {
    gcode_state: "PREPARE",
    subtask_name: "2600111",
    gcode_file: "/data/Metadata/plate_1.gcode",
    layer_num: 884,
    total_layer_num: 884,
  };
  const printing = {
    gcode_state: "RUNNING",
    layer_num: 1,
    total_layer_num: 4,
    mc_percent: 25,
    mc_remaining_time: 450,
  };

  it("waits for the first layer, then identifies the file by the print's layers and time", async () => {
    const t = setup(4);
    t.report(starting);
    expect(await t.analyze(0)).toBe(0);
    t.tick(40_000);
    t.report(printing);
    expect(await t.analyze(60_000)).toBe(1);
    expect(t.requests).toEqual([
      { facts: undefined, active: true },
      { facts: { layers: 4, totalMin: 600 }, active: true },
    ]);
  });

  it("drops a file whose layers don't match the print", async () => {
    const t = setup(7);
    t.report(starting);
    t.tick(40_000);
    t.report(printing);
    expect(await t.analyze(0)).toBe(0);
    for (let i = 0; i < 5; i++) expect(await t.analyze(3_600_000)).toBe(0);
    expect(t.store.dueAnalyses(Number.MAX_SAFE_INTEGER, 5)).toEqual([]);
  });

  it("doesn't look for a file for built-in calibration jobs", async () => {
    const t = setup(4);
    t.report({ ...starting, gcode_file: "/usr/etc/print/O1S/auto_cali_for_user_param.gcode" });
    expect(await t.analyze(0)).toBe(0);
    expect(t.requests).toEqual([]);
  });
});
