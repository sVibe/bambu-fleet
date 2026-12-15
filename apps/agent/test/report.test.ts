import type { ThreeMfHeader } from "@fleet/threemf";
import { describe, expect, it } from "vitest";
import { chooseFile, justSent, parseListTime } from "../src/fetchers/ftps.ts";
import { sameJobName } from "../src/fetchers/types.ts";
import { fileBaseName } from "../src/jobTracker.ts";
import { mergeReport, normalizeReport } from "../src/report.ts";

describe("mergeReport", () => {
  it("merges nested deltas and replaces arrays", () => {
    const state = mergeReport(
      {},
      { gcode_state: "IDLE", ams: { ams: [{ id: "0" }], tray_now: "1" }, hms: [1] },
    );
    mergeReport(state, { mc_percent: 5, ams: { tray_now: "2" }, hms: [] });
    expect(state).toEqual({
      gcode_state: "IDLE",
      mc_percent: 5,
      ams: { ams: [{ id: "0" }], tray_now: "2" },
      hms: [],
    });
  });
});

describe("normalizeReport", () => {
  it("normalizes temperatures, AMS trays, external spool and HMS", () => {
    const s = normalizeReport(
      "SN",
      {
        gcode_state: "RUNNING",
        subtask_name: "Gears",
        mc_percent: 42,
        mc_remaining_time: 33,
        layer_num: "10",
        total_layer_num: 100,
        nozzle_temper: 219.6,
        bed_temper: "55",
        print_error: 0,
        ams: {
          ams: [
            {
              id: "0",
              humidity: "4",
              humidity_raw: "31",
              temp: "24.5",
              tray: [
                {
                  id: "0",
                  tray_type: "PLA",
                  tray_color: "F98C36FF",
                  tray_info_idx: "GFA00",
                  remain: 72,
                  tag_uid: "A1B2",
                },
                { id: "1", tray_type: "", tray_info_idx: "GFG50", remain: -1, tag_uid: "0000000000000000" },
                { id: "2" },
              ],
            },
          ],
        },
        vt_tray: { id: "254", tray_type: "TPU", tray_color: "000000FF" },
        hms: [{ attr: 50336256, code: 131073 }],
      },
      true,
      123,
    );
    expect(s).toMatchObject({
      gcodeState: "RUNNING",
      jobName: "Gears",
      progressPct: 42,
      remainingMin: 33,
      layer: 10,
      bedTempC: 55,
      updatedAt: 123,
      hms: [{ code: "0300120000020001", severity: 2 }],
      externalSpools: [{ material: "TPU", color: "000000" }],
    });
    expect(s.ams[0]).toMatchObject({ id: 0, humidity: 31, tempC: 24.5 });
    expect(s.ams[0]?.trays).toEqual([
      { id: 0, material: "PLA", color: "F98C36", trayInfoIdx: "GFA00", remainPct: 72, rfid: true },
      { id: 1, material: "PETG-CF", color: null, trayInfoIdx: "GFG50", remainPct: null, rfid: false },
      { id: 2, material: null, color: null, trayInfoIdx: null, remainPct: null, rfid: false },
    ]);
  });
});

describe("file matching", () => {
  it("matches job names to 3MF file names", () => {
    expect(sameJobName("Bracket set.gcode.3mf", "Bracket set")).toBe(true);
    expect(sameJobName("bracket SET.3mf", "Bracket set")).toBe(true);
    expect(sameJobName("Other.gcode.3mf", "Bracket set")).toBe(false);
    // A project name ending in a dot: the H2D reports "Bracket set." and stores "Bracket set..gcode.3mf".
    expect(sameJobName("Bracket set..gcode.3mf", "Bracket set.")).toBe(true);
    expect(sameJobName("Bracket set.gcode.3mf", "Bracket set.")).toBe(true);
    expect(fileBaseName("/data/Metadata/plate_1.gcode")).toBeNull();
    expect(fileBaseName("/sdcard/Widget.gcode.3mf")).toBe("Widget");
  });

  const file = (name: string, size: number, header: Partial<ThreeMfHeader> = {}, modifiedAt = 1) => ({
    dir: "/",
    info: { name, size, isFile: true } as never,
    modifiedAt,
    header: { title: null, plateIndex: 1, layers: null, timeS: null, ...header },
  });
  const request = {
    jobId: "j",
    serial: "s",
    name: "2600111",
    gcodeFile: "/data/Metadata/plate_1.gcode",
    startedAt: 10_000_000,
  };
  const hours = (h: number) => h * 3600;
  const four = file("2600111 v2_4stk_DPJ.gcode.3mf", 4, { title: "2600111", layers: 119, timeS: hours(6.1) });
  const six = file("2600111 v2_6stk_NPJ.gcode.3mf", 6, { title: "2600111", layers: 119, timeS: hours(9) });
  const unrelated = file("Faucet cleaner lid.gcode.3mf", 9, { layers: 119, timeS: hours(9) }, 10_000_000);

  it("finds a file started from the printer's screen by its title, layers and print time", () => {
    const all = [unrelated, four, six];
    expect(chooseFile(all, { ...request, facts: { layers: 119, totalMin: 9.1 * 60 } })).toBe(six);
    expect(chooseFile(all, { ...request, facts: { layers: 119, totalMin: 6 * 60 } })).toBe(four);
    // A file named like the job doesn't win over the one that fits the print.
    const old = file("2600111.gcode.3mf", 7, { title: "2600111", layers: 119, timeS: hours(11) });
    expect(chooseFile([old, six], { ...request, facts: { layers: 119, totalMin: 9.1 * 60 } })).toBe(six);
  });

  it("leaves a job without a file rather than guess", () => {
    const facts = { layers: 119, totalMin: 9 * 60 };
    expect(chooseFile([unrelated], { ...request, facts })).toBeNull();
    expect(chooseFile([six], { ...request, facts: { layers: 80, totalMin: 9 * 60 } })).toBeNull();
    expect(chooseFile([six], { ...request, facts: { layers: 119, totalMin: 3 * 60 } })).toBeNull();
    // Variants that only the print time could tell apart.
    expect(chooseFile([four, six], { ...request, facts: { layers: 119, totalMin: null } })).toBeNull();
    expect(chooseFile([four, six], request)).toBeNull();
    expect(chooseFile([six, { ...six, dir: "/cache" }], request)).not.toBeNull();
    // The header describes plate 1 only, so it can't rule out plate 2.
    const plate2 = {
      ...request,
      gcodeFile: "/data/Metadata/plate_2.gcode",
      facts: { layers: 5, totalMin: 9 },
    };
    expect(chooseFile([six], plate2)).toBe(six);
  });

  it("takes a cloud job's file straight away only if it was just written", () => {
    const sent = file("2600111.gcode.3mf", 1, {}, 10_000_000 - 60_000);
    expect(justSent([unrelated, sent], request)).toBe(sent);
    expect(justSent([unrelated, file("2600111.gcode.3mf", 1, {}, 1)], request)).toBeNull();
  });

  it("parses Unix LIST dates as UTC", () => {
    const now = Date.UTC(2026, 10, 12, 8, 0);
    expect(parseListTime("Nov 09 14:26", now)).toBe(Date.UTC(2026, 10, 9, 14, 26));
    expect(parseListTime("Mar 25 2026", now)).toBe(Date.UTC(2026, 2, 25));
    // Year-less dates later than now are from last year.
    expect(parseListTime("Dec 30 10:00", now)).toBe(Date.UTC(2025, 11, 30, 10, 0));
    expect(parseListTime("2026-11-09", now)).toBeNull();
  });
});
