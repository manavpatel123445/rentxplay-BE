import { createHash, createHmac, randomUUID } from "node:crypto";
import { type CloudinaryConfig, env, type S3Config } from "../../config/env.ts";
import { HttpError } from "../../lib/http-error.ts";
import { UUID_RE } from "../../lib/validate.ts";
import {
  type AllowedImageType,
  type ItemPhotoUploadInput,
  MAX_PHOTO_BYTES,
  PHOTO_EXT,
  UPLOAD_EXPIRES_SECONDS,
} from "./uploads.schemas.ts";

let cloudinaryConfig: CloudinaryConfig | undefined = env.uploads.cloudinary;
let s3Config: S3Config | undefined = env.uploads.s3;
let allowLocalStub = env.uploads.allowLocalStub;

/** Tests only: override upload provider config or local stub flag without mutating process.env. */
export function configureUploadsForTests(options?: {
  cloudinary?: CloudinaryConfig | undefined;
  s3?: S3Config | undefined;
  allowLocalStub?: boolean;
}) {
  if (!options) {
    cloudinaryConfig = env.uploads.cloudinary;
    s3Config = env.uploads.s3;
    allowLocalStub = env.uploads.allowLocalStub;
    return;
  }
  cloudinaryConfig = "cloudinary" in options ? options.cloudinary : undefined;
  s3Config = "s3" in options ? options.s3 : undefined;
  allowLocalStub = !env.isProduction && (options.allowLocalStub ?? false);
}

const UUID_PART = UUID_RE.source.replace(/^\^|\$$/g, "");
const ITEM_KEY_RE = new RegExp(`^items\\/${UUID_PART}\\/${UUID_PART}\\.(jpg|png|webp)$`, "i");

export function isValidItemPhotoKey(key: string): boolean {
  return ITEM_KEY_RE.test(key);
}

export function isOwnedItemPhotoKey(userId: string, key: string): boolean {
  return isValidItemPhotoKey(key) && key.toLowerCase().startsWith(`items/${userId.toLowerCase()}/`);
}

function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
}

function hmac(key: Buffer | string, data: string): Buffer {
  return createHmac("sha256", key).update(data).digest();
}

function sha256Hex(data: string): string {
  return createHash("sha256").update(data).digest("hex");
}

/** Generates an AWS Signature Version 4 pre-signed PUT URL for S3 or compatible object stores. */
function signS3PutUrl(
  config: S3Config,
  key: string,
  contentType: AllowedImageType,
  contentLength: number,
  now = new Date(),
): string {
  const baseUrl = config.endpoint ? new URL(config.endpoint) : new URL(`https://${config.bucket}.s3.${config.region}.amazonaws.com`);
  const pathPrefix = config.endpoint ? `${baseUrl.pathname.replace(/\/+$/, "")}/${config.bucket}` : "";
  const canonicalPath = `${pathPrefix}/${key
    .split("/")
    .map(encodeRfc3986)
    .join("/")}`;

  const iso = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = iso.slice(0, 8);
  const credentialScope = `${dateStamp}/${config.region}/s3/aws4_request`;

  const headers: [string, string][] = [
    ["content-type", contentType],
    ["host", baseUrl.host],
  ];
  headers.push(["content-length", String(contentLength)]);
  headers.sort((a, b) => a[0].localeCompare(b[0]));

  const signedHeaders = headers.map(([name]) => name).join(";");
  const canonicalHeaders = headers.map(([name, val]) => `${name}:${val}\n`).join("");

  const queryPairs: [string, string][] = [
    ["X-Amz-Algorithm", "AWS4-HMAC-SHA256"],
    ["X-Amz-Credential", `${config.accessKeyId}/${credentialScope}`],
    ["X-Amz-Date", iso],
    ["X-Amz-Expires", String(UPLOAD_EXPIRES_SECONDS)],
    ["X-Amz-SignedHeaders", signedHeaders],
  ];
  queryPairs.sort((a, b) => a[0].localeCompare(b[0]));

  const canonicalQuery = queryPairs.map(([k, v]) => `${encodeRfc3986(k)}=${encodeRfc3986(v)}`).join("&");
  const canonicalRequest = ["PUT", canonicalPath, canonicalQuery, canonicalHeaders, signedHeaders, "UNSIGNED-PAYLOAD"].join("\n");
  const stringToSign = ["AWS4-HMAC-SHA256", iso, credentialScope, sha256Hex(canonicalRequest)].join("\n");

  const signingKey = hmac(hmac(hmac(hmac(`AWS4${config.secretAccessKey}`, dateStamp), config.region), "s3"), "aws4_request");
  const signature = hmac(signingKey, stringToSign).toString("hex");

  return `${baseUrl.origin}${canonicalPath}?${canonicalQuery}&X-Amz-Signature=${signature}`;
}

/** Stored photos are at most 2400 px on the long side (never upscaled). */
export const CLOUDINARY_LIMIT = "c_limit,h_2400,w_2400";

/** Signs a direct Cloudinary multipart POST upload locked to `public_id` and `allowed_formats`. */
function signCloudinaryUpload(
  config: CloudinaryConfig,
  publicId: string,
  allowedFormat: string,
  now = new Date(),
): { uploadUrl: string; fields: Record<string, string> } {
  const timestamp = String(Math.floor(now.getTime() / 1000));
  const paramsToSign: [string, string][] = [
    ["allowed_formats", allowedFormat],
    ["public_id", publicId],
    ["timestamp", timestamp],
    // Cloudinary can't sign a byte limit; this signed incoming transformation caps what is stored.
    ["transformation", CLOUDINARY_LIMIT],
  ];
  const serializedParams = paramsToSign
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([k, v]) => `${k}=${v}`)
    .join("&");

  const signature = createHash("sha1").update(`${serializedParams}${config.apiSecret}`).digest("hex");

  return {
    uploadUrl: `https://api.cloudinary.com/v1_1/${encodeURIComponent(config.cloudName)}/image/upload`,
    fields: {
      api_key: config.apiKey,
      timestamp,
      signature,
      public_id: publicId,
      allowed_formats: allowedFormat,
      transformation: CLOUDINARY_LIMIT,
    },
  };
}

export function createItemPhotoUploads(userId: string, input: ItemPhotoUploadInput) {
  return signUploads(`items/${userId}`, input);
}

const HANDOVER_KEY_RE = new RegExp(`^handover\\/(${UUID_PART})\\/(${UUID_PART})\\/${UUID_PART}\\.(jpg|png|webp)$`, "i");

/**
 * Pickup and return photos (FR-23) live under handover/<booking>/<uploader>/, so a key names the
 * booking and the person who uploaded it, and nobody can attach someone else's photo.
 */
export function createHandoverPhotoUploads(bookingId: string, userId: string, input: ItemPhotoUploadInput) {
  return signUploads(`handover/${bookingId}/${userId}`, input);
}

export function isOwnHandoverKey(bookingId: string, userId: string, key: string): boolean {
  const match = HANDOVER_KEY_RE.exec(key);
  return match !== null && match[1]?.toLowerCase() === bookingId.toLowerCase() && match[2]?.toLowerCase() === userId.toLowerCase();
}

function signUploads(prefix: string, input: ItemPhotoUploadInput) {
  const cloudinary = cloudinaryConfig;
  const s3 = s3Config;
  if (!cloudinary && !s3 && (env.isProduction || !allowLocalStub)) {
    throw new HttpError(503, "UPLOAD_UNAVAILABLE", "Photo uploads aren't available right now.");
  }

  return {
    data: input.contentTypes.map((contentType, index) => {
      const ext = PHOTO_EXT[contentType];
      const publicId = `${prefix}/${randomUUID()}`;
      const s3Key = `${publicId}.${ext}`;
      const contentLength = input.contentLengths[index] ?? MAX_PHOTO_BYTES; // the schema sends one per photo

      if (cloudinary) {
        const signed = signCloudinaryUpload(cloudinary, publicId, ext);
        return {
          uploadUrl: signed.uploadUrl,
          method: "POST" as const,
          fields: signed.fields,
          s3Key,
          contentType,
          maxBytes: MAX_PHOTO_BYTES,
          expiresInSeconds: UPLOAD_EXPIRES_SECONDS,
        };
      }

      const uploadUrl = s3
        ? signS3PutUrl(s3, s3Key, contentType, contentLength)
        : `http://localhost:${env.port}/dev-uploads/${s3Key}?contentType=${encodeURIComponent(contentType)}&maxBytes=${MAX_PHOTO_BYTES}`;

      return {
        uploadUrl,
        method: "PUT" as const,
        s3Key,
        contentType,
        maxBytes: MAX_PHOTO_BYTES,
        expiresInSeconds: UPLOAD_EXPIRES_SECONDS,
      };
    }),
  };
}
