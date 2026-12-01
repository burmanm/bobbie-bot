import { test } from "node:test";
import assert from "node:assert/strict";
import { writeZip } from "./testing.ts";
import { readZip, ZipError } from "./zip.ts";

test("reads stored and deflated entries, skipping unwanted ones and directories", () => {
  const zip = writeZip([
    { name: "run-1/08-record.json", data: '{"a":1}' },
    { name: "run-1/scripts.json", data: "[]", store: true },
    { name: "run-1/", data: "" },
    { name: "notes.txt", data: "x".repeat(1000) },
  ]);
  const all = readZip(zip, (n) => n.endsWith(".json"));
  assert.deepEqual(
    all.map((e) => [e.name, e.data.toString()]),
    [
      ["run-1/08-record.json", '{"a":1}'],
      ["run-1/scripts.json", "[]"],
    ],
  );
});

test("caps: entries, entry size, total size", () => {
  const zip = writeZip([
    { name: "a.json", data: "x".repeat(100) },
    { name: "b.json", data: "y".repeat(100) },
  ]);
  assert.throws(() => readZip(zip, undefined, { maxEntries: 1, maxEntryBytes: 1000, maxTotalBytes: 1000 }), /more than 1 entries/);
  assert.throws(() => readZip(zip, undefined, { maxEntries: 10, maxEntryBytes: 50, maxTotalBytes: 1000 }), /over 50 bytes/);
  assert.throws(() => readZip(zip, undefined, { maxEntries: 10, maxEntryBytes: 1000, maxTotalBytes: 150 }), /over 150 bytes uncompressed/);
  // An unwanted entry is not inflated and does not count towards the size caps.
  assert.equal(readZip(zip, (n) => n === "a.json", { maxEntries: 10, maxEntryBytes: 1000, maxTotalBytes: 150 }).length, 1);
});

test("a directory that understates the size cannot inflate past it", () => {
  const zip = writeZip([{ name: "a.json", data: "z".repeat(10_000) }]);
  // Patch the central directory's uncompressed size down to 10 bytes.
  const cd = zip.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  zip.writeUInt32LE(10, cd + 24);
  assert.throws(() => readZip(zip), ZipError);
});

test("garbage, truncation, duplicates and encryption are refused", () => {
  assert.throws(() => readZip(Buffer.from("not a zip")), /not a zip archive/);
  const zip = writeZip([{ name: "a.json", data: "{}" }]);
  assert.throws(() => readZip(zip.subarray(10)), ZipError);
  assert.throws(() => readZip(writeZip([{ name: "a.json", data: "1" }, { name: "a.json", data: "2" }])), /duplicate entry/);
  const enc = writeZip([{ name: "a.json", data: "{}" }]);
  const cd = enc.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  enc.writeUInt16LE(1, cd + 8);
  assert.throws(() => readZip(enc), /encrypted/);
});
