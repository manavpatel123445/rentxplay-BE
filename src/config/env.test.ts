import { describe, expect, test } from "@jest/globals";
import { parseApiBasePath } from "./env.ts";

describe("parseApiBasePath", () => {
  test("defaults to /api/v1 and strips trailing slashes", () => {
    expect(parseApiBasePath(undefined)).toBe("/api/v1");
    expect(parseApiBasePath("")).toBe("/api/v1");
    expect(parseApiBasePath("  ")).toBe("/api/v1");
    expect(parseApiBasePath("/api/v1/")).toBe("/api/v1");
    expect(parseApiBasePath("/v2")).toBe("/v2");
  });

  test("rejects missing leading slash, root-only path, and dot segments", () => {
    for (const bad of ["/", "api/v1", "/.", "/..", "/api/.", "/api/../v2", "/api/v1?x=1"]) {
      expect(() => parseApiBasePath(bad)).toThrow(/API_BASE_PATH/);
    }
  });
});
