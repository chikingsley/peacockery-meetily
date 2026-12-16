import { describe, expect, test } from "bun:test";

import { base64ToUint8Array } from "./base64";

describe("base64ToUint8Array", () => {
  test("decodes 3200-byte 16kHz PCM frames accurately", () => {
    const src = new Uint8Array(3200);
    for (let i = 0; i < src.length; i += 1) {
      src[i] = (i * 37 + 13) & 0xff;
    }
    const encoded = Buffer.from(src).toString("base64");
    const decoded = base64ToUint8Array(encoded);
    expect(decoded.byteLength).toBe(3200);
    expect(Buffer.from(decoded).equals(Buffer.from(src))).toBe(true);
  });

  test("handles padding variants and empty input", () => {
    expect(base64ToUint8Array("").byteLength).toBe(0);
    expect(Buffer.from(base64ToUint8Array("YQ==")).toString("utf8")).toBe("a");
    expect(Buffer.from(base64ToUint8Array("YWI=")).toString("utf8")).toBe("ab");
    expect(Buffer.from(base64ToUint8Array("YWJj")).toString("utf8")).toBe("abc");
  });
});
