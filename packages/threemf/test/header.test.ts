import { describe, expect, it } from "vitest";
import { ThreeMfHeaderReader } from "../src/index.ts";
import { buildSample3mf } from "../src/testing.ts";

function read(bytes: Uint8Array, chunk = 64): ThreeMfHeaderReader {
  const reader = new ThreeMfHeaderReader();
  for (let i = 0; i < bytes.length && !reader.done; i += chunk) reader.push(bytes.subarray(i, i + chunk));
  return reader;
}

describe("ThreeMfHeaderReader", () => {
  it("reads title, plate, layers and time from the start of a 3MF", () => {
    const options = { title: "Jig &amp; lid v2", plateIndex: 2, layers: 119, time: "1d 2h 3m 4s" };
    for (const streaming of [false, true]) {
      const reader = read(buildSample3mf({ ...options, streaming }));
      expect(reader.done).toBe(true);
      expect(reader.header).toEqual({ title: "Jig & lid v2", plateIndex: 2, layers: 119, timeS: 93_784 });
    }
  });

  it("copes with files that have no title or aren't archives", () => {
    expect(read(buildSample3mf()).header).toMatchObject({ title: null, layers: 4 });
    const junk = new TextEncoder().encode("not a zip file at all");
    expect(read(junk).header).toEqual({ title: null, plateIndex: null, layers: null, timeS: null });
  });
});
