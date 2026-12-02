import { describe, expect, it } from "vitest";
import {
  buildSourceKey,
  isSafeSourceKey,
  isSafeTargetKey,
  sanitizeFilename,
} from "../src/shared/keys.js";

describe("key helpers", () => {
  it("strips directories and unsafe characters from filenames", () => {
    expect(sanitizeFilename("../../etc/passwd")).toBe("passwd");
    expect(sanitizeFilename("..\\..\\evil.exe")).toBe("evil.exe");
    expect(sanitizeFilename("../.hidden")).toBe("hidden");
    expect(sanitizeFilename("My Photo (final)!.PNG")).toBe("My_Photo_final_.PNG");
    expect(sanitizeFilename("")).toBe("upload");
  });

  it("builds namespaced, collision-resistant source keys", () => {
    const key = buildSourceKey("photo.png");
    expect(key).toMatch(/^uploads\/[0-9a-f-]{36}\/photo\.png$/);
    expect(isSafeSourceKey(key)).toBe(true);
    expect(key).not.toBe(buildSourceKey("photo.png"));
  });

  it("rejects unsafe or wrongly namespaced keys", () => {
    expect(isSafeSourceKey("uploads/photo.png")).toBe(true);
    expect(isSafeSourceKey("uploads/3f2504e0-4f89-11d3-9a0c-0305e82c3301/photo.png")).toBe(true);
    expect(isSafeSourceKey("uploads/../etc/passwd")).toBe(false);
    expect(isSafeSourceKey("photo.png")).toBe(false);
    expect(isSafeSourceKey("/uploads/photo.png")).toBe(false);
    expect(isSafeSourceKey("uploads/a/b.png")).toBe(false);

    expect(isSafeTargetKey("converted/abc-123.zip")).toBe(true);
    expect(isSafeTargetKey("converted/../x.zip")).toBe(false);
    expect(isSafeTargetKey("converted/abc-123.tar")).toBe(false);
    expect(isSafeTargetKey("uploads/abc-123.zip")).toBe(false);
  });
});
