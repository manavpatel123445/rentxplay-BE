/**
 * Pre-signed item photo upload tests (POST /api/v1/uploads/item-photos).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "@jest/globals";
import { createHash, randomUUID } from "node:crypto";
import request from "supertest";
import { z } from "zod";
import { createApp } from "../../app.ts";
import { prisma } from "../../lib/db.ts";
import { resetRateLimits } from "../../middlewares/rate-limit.ts";
import { issueRefreshToken, signAccessToken } from "../auth/tokens.ts";
import { configureUploadsForTests } from "./uploads.service.ts";

const app = createApp();
const run = randomUUID().slice(0, 8);

let verifiedUserId = "";
let verifiedToken = "";
let unverifiedToken = "";

const uploadListBody = z.strictObject({
  data: z.array(
    z.strictObject({
      uploadUrl: z.url(),
      method: z.enum(["PUT", "POST"]),
      fields: z.record(z.string(), z.string()).optional(),
      s3Key: z.string(),
      contentType: z.enum(["image/jpeg", "image/png", "image/webp"]),
      maxBytes: z.number().int(),
      expiresInSeconds: z.number().int(),
    }),
  ),
});
const errorBody = z.object({ error: z.object({ code: z.string(), fields: z.record(z.string(), z.string()).optional() }) });
const errorCode = (res: request.Response) => errorBody.parse(res.body).error.code;

beforeAll(async () => {
  const [verified, unverified] = await Promise.all([
    prisma.user.create({
      data: { email: `test-uploads-v-${run}@rentxplay.test`, emailVerifiedAt: new Date(), name: "Verified" },
    }),
    prisma.user.create({
      data: { email: `test-uploads-u-${run}@rentxplay.test`, name: "Unverified" },
    }),
  ]);
  verifiedUserId = verified.id;
  verifiedToken = await signAccessToken(verified.id, "user", (await issueRefreshToken(verified.id)).sessionId);
  unverifiedToken = await signAccessToken(unverified.id, "user", (await issueRefreshToken(unverified.id)).sessionId);
});

beforeEach(() => {
  resetRateLimits();
  configureUploadsForTests(undefined);
});

afterAll(async () => {
  configureUploadsForTests(undefined);
  await prisma.user.deleteMany({ where: { email: { startsWith: "test-uploads-", endsWith: `-${run}@rentxplay.test` } } });
  await prisma.$disconnect();
});

const postUpload = (token: string, body: Record<string, unknown>) =>
  request(app).post("/api/v1/uploads/item-photos").set("Authorization", `Bearer ${token}`).send(body);

describe("POST /api/v1/uploads/item-photos", () => {
  test("requires authentication and verified email", async () => {
    expect((await request(app).post("/api/v1/uploads/item-photos").send({ count: 1, contentTypes: ["image/jpeg"] })).status).toBe(401);
    const unverified = await postUpload(unverifiedToken, { count: 1, contentTypes: ["image/jpeg"], contentLengths: [1024] });
    expect([unverified.status, errorCode(unverified)]).toEqual([403, "EMAIL_NOT_VERIFIED"]);
  });

  test("answers 503 UPLOAD_UNAVAILABLE when no provider is configured and local stub is off", async () => {
    configureUploadsForTests({ cloudinary: undefined, s3: undefined, allowLocalStub: false });
    const res = await postUpload(verifiedToken, { count: 1, contentTypes: ["image/jpeg"], contentLengths: [1024] });
    expect([res.status, errorCode(res)]).toEqual([503, "UPLOAD_UNAVAILABLE"]);
  });

  test("returns user-scoped s3Keys and signed Cloudinary POST fields when Cloudinary is configured", async () => {
    const apiSecret = "test_cloudinary_secret_12345";
    configureUploadsForTests({
      cloudinary: {
        cloudName: "gearloop-demo",
        apiKey: "123456789012345",
        apiSecret,
      },
    });

    const res = await postUpload(verifiedToken, {
      count: 2,
      contentTypes: ["image/jpeg", "image/webp"],
      contentLengths: [1024, 2048],
    });
    expect(res.status).toBe(201);
    const items = uploadListBody.parse(res.body).data;
    expect(items).toHaveLength(2);

    const exts = ["jpg", "webp"];
    items.forEach((entry, idx) => {
      const ext = exts[idx] ?? "jpg";
      expect(entry.method).toBe("POST");
      expect(entry.uploadUrl).toBe("https://api.cloudinary.com/v1_1/gearloop-demo/image/upload");
      expect(entry.s3Key).toMatch(new RegExp(`^items/${verifiedUserId}/[0-9a-f-]{36}\\.${ext}$`));
      expect(entry.fields?.api_key).toBe("123456789012345");
      expect(entry.fields?.allowed_formats).toBe(ext);
      expect(entry.fields?.public_id).toBe(entry.s3Key.replace(/\.(jpg|png|webp)$/, ""));
      expect(entry.fields?.transformation).toBe("c_limit,h_2400,w_2400");

      const expectedSig = createHash("sha1")
        .update(
          `allowed_formats=${entry.fields?.allowed_formats}&public_id=${entry.fields?.public_id}&timestamp=${entry.fields?.timestamp}&transformation=c_limit,h_2400,w_2400${apiSecret}`,
        )
        .digest("hex");
      expect(entry.fields?.signature).toBe(expectedSig);
    });
  });

  test("returns user-scoped s3Keys and AWS SigV4 pre-signed PUT URLs when S3 is configured", async () => {
    configureUploadsForTests({
      s3: {
        bucket: "gearloop-test-media",
        region: "ap-south-1",
        accessKeyId: "AKIAIOSFODNN7EXAMPLE",
        secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      },
    });

    const res = await postUpload(verifiedToken, {
      count: 3,
      contentTypes: ["image/jpeg", "image/png", "image/webp"],
      contentLengths: [1024, 2048, 4096],
    });
    expect(res.status).toBe(201);
    const items = uploadListBody.parse(res.body).data;
    expect(items).toHaveLength(3);

    const exts = ["jpg", "png", "webp"];
    items.forEach((entry, idx) => {
      expect(entry.s3Key).toMatch(new RegExp(`^items/${verifiedUserId}/[0-9a-f-]{36}\\.${exts[idx]}$`));
      expect(entry.maxBytes).toBe(5 * 1024 * 1024);
      expect(entry.expiresInSeconds).toBe(300);

      const url = new URL(entry.uploadUrl);
      expect(url.host).toBe("gearloop-test-media.s3.ap-south-1.amazonaws.com");
      expect(url.searchParams.get("X-Amz-Algorithm")).toBe("AWS4-HMAC-SHA256");
      expect(url.searchParams.get("X-Amz-SignedHeaders")).toBe("content-length;content-type;host");
      expect(url.searchParams.get("X-Amz-Signature")).toMatch(/^[0-9a-f]{64}$/);
    });
  });

  test("supports local dev stub when explicitly enabled outside production", async () => {
    configureUploadsForTests({ allowLocalStub: true });
    const res = await postUpload(verifiedToken, { count: 1, contentTypes: ["image/png"], contentLengths: [1024] });
    expect(res.status).toBe(201);
    const entry = uploadListBody.parse(res.body).data[0];
    expect(entry?.s3Key).toMatch(new RegExp(`^items/${verifiedUserId}/[0-9a-f-]{36}\\.png$`));
    expect(entry?.uploadUrl).toContain("/dev-uploads/items/");
  });

  test("rejects SVG, HTML, invalid counts, missing or mismatched sizes, and oversized files", async () => {
    configureUploadsForTests({ allowLocalStub: true });
    const cases: Record<string, unknown>[] = [
      { count: 1, contentTypes: ["image/svg+xml"] },
      { count: 1, contentTypes: ["text/html"] },
      { count: 1, contentTypes: ["application/pdf"] },
      { count: 0, contentTypes: [] },
      { count: 9, contentTypes: Array.from({ length: 9 }, () => "image/jpeg") },
      { count: 2, contentTypes: ["image/jpeg"] },
      { count: 1, contentTypes: ["image/jpeg"], contentLengths: [5 * 1024 * 1024 + 1] },
      // No sizes: the signed URL couldn't cap the file.
      { count: 1, contentTypes: ["image/jpeg"] },
      { count: 2, contentTypes: ["image/jpeg", "image/png"], contentLengths: [1024] },
    ];
    for (const body of cases) {
      const res = await postUpload(verifiedToken, body);
      expect([res.status, errorCode(res)]).toEqual([400, "VALIDATION_FAILED"]);
    }
  });
});
