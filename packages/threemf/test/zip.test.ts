import { strToU8, Zip, ZipDeflate, ZipPassThrough } from "fflate";
import { describe, expect, it } from "vitest";
import { walkZip } from "../src/zip.ts";

/** A streaming archive: entry sizes only follow each entry's data, as Bambu Studio writes them. */
function streamingZip(files: Record<string, Uint8Array>, stored = false): Uint8Array {
  const parts: Uint8Array[] = [];
  const zip = new Zip((err, data) => {
    if (err) throw err;
    parts.push(data);
  });
  for (const [name, bytes] of Object.entries(files)) {
    // Level 0 deflate keeps the bytes literal, so the signatures below appear as-is in the compressed data.
    const entry = stored ? new ZipPassThrough(name) : new ZipDeflate(name, { level: 0 });
    zip.add(entry);
    entry.push(bytes, true);
  }
  zip.end();
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

async function* inChunks(bytes: Uint8Array, size: number): AsyncIterable<Uint8Array> {
  for (let i = 0; i < bytes.length; i += size) yield bytes.subarray(i, i + size);
}

async function readAll(source: Uint8Array | AsyncIterable<Uint8Array>): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  await walkZip(source, (name) => {
    const decoder = new TextDecoder();
    let text = "";
    return { data: (c) => (text += decoder.decode(c, { stream: true })), end: () => (out[name] = text) };
  });
  return out;
}

// Signatures a naive scanner would take for the end of the entry, including a data descriptor with a plausible
// (but wrong) size.
const decoys =
  "G1 X1\nPK\x03\x04 junk\nPK\x01\x02 more\nPK\x07\x08\x00\x00\x00\x00\x05\x00\x00\x00\x05\x00\x00\x00 end\n";
const gcode = decoys.repeat(200);

describe("walkZip", () => {
  it("reads entries whose data contains zip signatures", async () => {
    for (const stored of [false, true]) {
      const bytes = streamingZip(
        { "Metadata/plate_1.gcode": strToU8(gcode, true), "after.txt": strToU8("ok") },
        stored,
      );
      expect(bytes.indexOf(0x50)).toBeGreaterThanOrEqual(0);
      for (const chunk of [bytes.length, 4096, 7, 1]) {
        const files = await readAll(inChunks(bytes, chunk));
        expect(files["Metadata/plate_1.gcode"]).toBe(gcode);
        expect(files["after.txt"]).toBe("ok");
      }
    }
  });

  it("rejects an archive cut off inside an entry", async () => {
    const bytes = streamingZip({ "a.gcode": strToU8(gcode, true) });
    await expect(readAll(bytes.subarray(0, bytes.length / 2))).rejects.toThrow();
  });
});
