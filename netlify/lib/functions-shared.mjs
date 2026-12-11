import jobs from "../../jobs.json" with { type: "json" };
import siteConfig from "../../site-config.json" with { type: "json" };

export const MAX_REQUEST_BYTES = 4 * 1024 * 1024;
export const MAX_RESUME_BYTES = 3 * 1024 * 1024;
export const APPLICATIONS_STORE = "vp-applications";
export const RESUMES_STORE = "vp-resumes";
export const BLOBS_REGION = "eu-central-1";

const applicationRateLimits = new Map();
export const APPLICATION_RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;
export const APPLICATION_RATE_LIMIT_MAX = 5;

export function getClientIp(request) {
  return request.headers.get("x-nf-client-connection-ip")
    ?? request.headers.get("x-forwarded-for")?.split(",")[0]?.trim()
    ?? "unknown";
}

export function checkApplicationRateLimit(request, now = Date.now()) {
  const key = getClientIp(request);
  const cutoff = now - APPLICATION_RATE_LIMIT_WINDOW_MS;
  const timestamps = (applicationRateLimits.get(key) ?? []).filter((timestamp) => timestamp > cutoff);
  if (timestamps.length >= APPLICATION_RATE_LIMIT_MAX) {
    applicationRateLimits.set(key, timestamps);
    return false;
  }
  timestamps.push(now);
  applicationRateLimits.set(key, timestamps);
  return true;
}

const allowedDirections = new Set([
  "",
  "production",
  "logistics",
  "automotive",
  "hospitality",
  "other",
]);
const publicConfigKeys = ["email", "phone", "instagram", "telegram"];

export class RequestError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

export function getActiveJobs(now = Date.now(), records = jobs) {
  if (!Array.isArray(records)) throw new TypeError("Vacancy data must be a JSON array.");
  return records.filter((job) => {
    if (!job || typeof job !== "object" || typeof job.id !== "string") {
      throw new TypeError("Every vacancy must have a string ID.");
    }
    if (job.active !== true && job.status !== "active") return false;
    if (!job.expiresAt) return true;

    const expiresAt = Date.parse(String(job.expiresAt));
    if (!Number.isFinite(expiresAt)) {
      throw new TypeError("Vacancy expiry dates must be valid ISO 8601 timestamps.");
    }
    return expiresAt >= now;
  });
}

export function getPublicConfig(config = siteConfig) {
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    throw new TypeError("Site config must be a JSON object.");
  }
  return Object.fromEntries(publicConfigKeys.map((key) => [
    key,
    config[key] === undefined ? "" : String(config[key]),
  ]));
}

export function jsonResponse(status, data) {
  return Response.json(data, {
    status,
    headers: {
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "strict-origin-when-cross-origin",
      "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
      "Content-Security-Policy": "default-src 'self'; img-src 'self' https://images.unsplash.com; style-src 'self' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; script-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'",
    },
  });
}

function cleanText(value, maximum) {
  return Array.from(value.trim())
    .filter((character) => !/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/u.test(character))
    .slice(0, maximum)
    .join("");
}

function validateDocx(payload) {
  const minimumEndRecordSize = 22;
  const maximumCommentLength = 0xffff;
  const endRecordSignature = 0x06054b50;
  const centralRecordSignature = 0x02014b50;
  const localRecordSignature = 0x04034b50;
  const endRecordSearchStart = Math.max(0, payload.length - minimumEndRecordSize - maximumCommentLength);
  let endRecordOffset = -1;

  for (let offset = payload.length - minimumEndRecordSize; offset >= endRecordSearchStart; offset -= 1) {
    if (payload.readUInt32LE(offset) === endRecordSignature) {
      endRecordOffset = offset;
      break;
    }
  }
  if (endRecordOffset < 0 || endRecordOffset + minimumEndRecordSize > payload.length) {
    throw new RequestError(400, "invalid_file");
  }

  const diskNumber = payload.readUInt16LE(endRecordOffset + 4);
  const centralDirectoryDisk = payload.readUInt16LE(endRecordOffset + 6);
  const entriesOnDisk = payload.readUInt16LE(endRecordOffset + 8);
  const entryCount = payload.readUInt16LE(endRecordOffset + 10);
  const centralDirectorySize = payload.readUInt32LE(endRecordOffset + 12);
  const centralDirectoryOffset = payload.readUInt32LE(endRecordOffset + 16);
  const commentLength = payload.readUInt16LE(endRecordOffset + 20);
  if (
    diskNumber !== 0
    || centralDirectoryDisk !== 0
    || entriesOnDisk !== entryCount
    || entryCount === 0
    || entryCount > 4000
    || entryCount === 0xffff
    || centralDirectorySize === 0xffffffff
    || centralDirectoryOffset === 0xffffffff
    || endRecordOffset + minimumEndRecordSize + commentLength !== payload.length
    || centralDirectoryOffset + centralDirectorySize !== endRecordOffset
  ) {
    throw new RequestError(400, "invalid_file");
  }

  let hasContentTypes = false;
  let hasDocument = false;
  let cursor = centralDirectoryOffset;
  for (let index = 0; index < entryCount; index += 1) {
    if (cursor + 46 > endRecordOffset || payload.readUInt32LE(cursor) !== centralRecordSignature) {
      throw new RequestError(400, "invalid_file");
    }
    const flags = payload.readUInt16LE(cursor + 8);
    const compressedSize = payload.readUInt32LE(cursor + 20);
    const uncompressedSize = payload.readUInt32LE(cursor + 24);
    const filenameLength = payload.readUInt16LE(cursor + 28);
    const extraLength = payload.readUInt16LE(cursor + 30);
    const entryCommentLength = payload.readUInt16LE(cursor + 32);
    const diskStart = payload.readUInt16LE(cursor + 34);
    const localHeaderOffset = payload.readUInt32LE(cursor + 42);
    const entryEnd = cursor + 46 + filenameLength + extraLength + entryCommentLength;
    if (
      entryEnd > endRecordOffset
      || diskStart !== 0
      || (flags & (1 | 0x40 | 0x2000)) !== 0
      || uncompressedSize > 25 * 1024 * 1024
      || uncompressedSize === 0xffffffff
      || compressedSize === 0xffffffff
      || localHeaderOffset + 30 > centralDirectoryOffset
      || payload.readUInt32LE(localHeaderOffset) !== localRecordSignature
    ) {
      throw new RequestError(400, "invalid_file");
    }

    const localFilenameLength = payload.readUInt16LE(localHeaderOffset + 26);
    const localExtraLength = payload.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localFilenameLength + localExtraLength;
    if (dataStart + compressedSize > centralDirectoryOffset) {
      throw new RequestError(400, "invalid_file");
    }
    const filename = payload.toString("utf8", cursor + 46, cursor + 46 + filenameLength);
    const localFilename = payload.toString("utf8", localHeaderOffset + 30, localHeaderOffset + 30 + localFilenameLength);
    if (filename.includes("\uFFFD") || localFilename !== filename) {
      throw new RequestError(400, "invalid_file");
    }
    hasContentTypes ||= filename === "[Content_Types].xml";
    hasDocument ||= filename === "word/document.xml";
    if (filename.toLowerCase().endsWith("vbaproject.bin")) {
      throw new RequestError(400, "invalid_file");
    }
    cursor = entryEnd;
  }
  if (cursor !== endRecordOffset || !hasContentTypes || !hasDocument) {
    throw new RequestError(400, "invalid_file");
  }
  return ".docx";
}

export function validateResume(filename, payload) {
  const extension = filename.slice(filename.lastIndexOf(".")).toLowerCase();
  if (payload.length > MAX_RESUME_BYTES) {
    throw new RequestError(413, "file_too_large");
  }
  if (!payload.length || ![".pdf", ".docx"].includes(extension)) {
    throw new RequestError(400, "invalid_file");
  }
  if (extension === ".pdf") {
    if (!payload.subarray(0, 1024).toString("latin1").trimStart().startsWith("%PDF-")) {
      throw new RequestError(400, "invalid_file");
    }
    return ".pdf";
  }
  return validateDocx(payload);
}

function validName(value) {
  return /^[\p{Script=Latin}\p{M}]+(?:[ '-’][\p{Script=Latin}\p{M}]+)*$/u.test(value);
}

function validPhone(value) {
  if (!/^(?:\+|\(\+)?[0-9\s().-]+$/u.test(value)) return false;
  const digitCount = (value.match(/[0-9]/g) ?? []).length;
  if (digitCount < 7 || digitCount > 18) return false;

  let parenthesisDepth = 0;
  for (const character of value) {
    if (character === "(") {
      if (parenthesisDepth !== 0) return false;
      parenthesisDepth += 1;
    } else if (character === ")") {
      if (parenthesisDepth !== 1) return false;
      parenthesisDepth -= 1;
    }
  }
  return parenthesisDepth === 0;
}

function validEmail(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(value);
}

export function validateSubmission(fields, resume, activeJobs = getActiveJobs()) {
  const rawName = fields.get("name") ?? "";
  const rawPhone = fields.get("phone") ?? "";
  const rawEmail = fields.get("email") ?? "";
  const rawComment = fields.get("comment") ?? "";
  const nameLength = Array.from(rawName).length;
  const phoneLength = Array.from(rawPhone).length;
  const emailLength = Array.from(rawEmail).length;
  const commentLength = Array.from(rawComment).length;

  if (commentLength > 2000) throw new RequestError(400, "invalid_comment");
  if (nameLength > 120 || phoneLength > 30 || emailLength > 254) {
    throw new RequestError(400, "invalid_submission");
  }

  const name = cleanText(rawName, 120);
  const phone = cleanText(rawPhone, 30);
  const email = cleanText(rawEmail, 254);
  const comment = cleanText(rawComment, 2000);
  const direction = (fields.get("direction") ?? "").trim();
  const vacancyId = (fields.get("vacancy_id") ?? "").trim();

  if (name.length < 2 || !validName(name)) {
    throw new RequestError(400, "invalid_name");
  }
  if (!validPhone(phone)) {
    throw new RequestError(400, "invalid_phone");
  }
  if (email && !validEmail(email)) {
    throw new RequestError(400, "invalid_email");
  }
  if (!allowedDirections.has(direction) || vacancyId.length > 128) {
    throw new RequestError(400, "invalid_submission");
  }
  if (fields.get("consent") !== "true") throw new RequestError(400, "invalid_consent");
  if (vacancyId && !activeJobs.some((job) => job.id === vacancyId)) {
    throw new RequestError(400, "vacancy_unavailable");
  }

  const resumeExtension = resume ? validateResume(resume.name, resume.bytes) : null;
  return {
    name,
    phone,
    email,
    comment,
    direction,
    vacancyId,
    resumeExtension,
  };
}

export async function readLimitedBody(request) {
  const contentLengthHeader = request.headers.get("content-length");
  if (contentLengthHeader !== null) {
    if (!/^\d+$/u.test(contentLengthHeader) || Number(contentLengthHeader) <= 0) {
      throw new RequestError(400, "invalid_request");
    }
    if (Number(contentLengthHeader) > MAX_REQUEST_BYTES) {
      throw new RequestError(413, "request_too_large");
    }
  }
  if (!request.body) throw new RequestError(400, "invalid_request");

  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_REQUEST_BYTES) {
      await reader.cancel();
      throw new RequestError(413, "request_too_large");
    }
    chunks.push(Buffer.from(value));
  }
  if (!total) throw new RequestError(400, "invalid_request");
  return Buffer.concat(chunks, total);
}

export async function parseApplicationForm(request) {
  const contentType = request.headers.get("content-type") ?? "";
  if (!/^multipart\/form-data\s*;/iu.test(contentType)) {
    throw new RequestError(400, "invalid_content_type");
  }
  const body = await readLimitedBody(request);
  let form;
  try {
    form = await new Request(request.url, {
      method: "POST",
      headers: { "content-type": contentType },
      body,
    }).formData();
  } catch (error) {
    if (error instanceof TypeError) {
      throw new RequestError(400, "invalid_content_type");
    }
    throw error;
  }

  const fields = new Map();
  const seenNames = new Set();
  let resume = null;
  for (const [key, value] of form.entries()) {
    if (seenNames.has(key)) throw new RequestError(400, "invalid_submission");
    seenNames.add(key);
    if (value instanceof File) {
      if (key !== "resume") throw new RequestError(400, "invalid_file");
      if (!value.name && value.size === 0) continue;
      if (value.size > MAX_RESUME_BYTES) throw new RequestError(413, "file_too_large");
      resume = {
        name: value.name.replaceAll("\\", "/").split("/").at(-1),
        bytes: Buffer.from(await value.arrayBuffer()),
      };
      continue;
    }
    if (fields.has(key) || Buffer.byteLength(value, "utf8") > 4096) {
      throw new RequestError(400, "invalid_submission");
    }
    fields.set(key, value);
  }
  return { fields, resume };
}

export function recordKey(applicationId) {
  return `applications/${applicationId}.json`;
}

export function resumeKey(applicationId, extension) {
  return `resumes/${applicationId}${extension}`;
}
