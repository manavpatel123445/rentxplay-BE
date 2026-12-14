/** Every response carries an X-Request-Id; a sane incoming one is kept, anything else replaced. */
import { describe, expect, test } from "@jest/globals";
import express from "express";
import request from "supertest";
import { requestId } from "./request-id.ts";

const app = express()
  .use(requestId)
  .get("/", (req, res) => {
    res.json({ id: req.requestId });
  });

describe("request id", () => {
  test("makes a new id when none is sent", async () => {
    const res = await request(app).get("/");
    expect(res.headers["x-request-id"]).toMatch(/^[0-9a-f-]{36}$/);
    expect(res.body).toEqual({ id: res.headers["x-request-id"] });
  });

  test("keeps a well-formed id from the proxy", async () => {
    const res = await request(app).get("/").set("X-Request-Id", "rndr-abc123DEF_456");
    expect(res.headers["x-request-id"]).toBe("rndr-abc123DEF_456");
  });

  test("replaces ids that could break log lines", async () => {
    for (const bad of ["short", "has space here", "semi;colon=value", "x".repeat(65)]) {
      const res = await request(app).get("/").set("X-Request-Id", bad);
      expect(res.headers["x-request-id"]).toMatch(/^[0-9a-f-]{36}$/);
    }
  });
});
