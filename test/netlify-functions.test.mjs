import assert from "node:assert/strict";
import { test } from "node:test";
import {
  APPLICATIONS_STORE,
  MAX_REQUEST_BYTES,
  MAX_RESUME_BYTES,
  RESUMES_STORE,
  RequestError,
  getActiveJobs,
  getPublicConfig,
  validateResume,
} from "../netlify/lib/functions-shared.mjs";
import { createApplicationsHandler } from "../netlify/functions/applications.mjs";

const activeJobs = [{ id: "current-offer" }];
const applicationId = "0123456789abcdef0123456789abcdef";

function createMemoryStore() {
  const entries = new Map();
  return {
    entries,
    async set(key, value, options = {}) {
      if (options.onlyIfNew && entries.has(key)) return { modified: false };
      const bytes = value instanceof Blob ? await value.arrayBuffer() : value;
      entries.set(key, Buffer.from(bytes));
      return { modified: true };
    },
    async setJSON(key, value, options = {}) {
      if (options.onlyIfNew && entries.has(key)) return { modified: false };
      entries.set(key, Buffer.from(JSON.stringify(value)));
      return { modified: true };
    },
    async get(key, options = {}) {
      const value = entries.get(key);
      if (!value) return null;
      if (options.type === "json") return JSON.parse(value.toString("utf8"));
      return value;
    },
    async delete(key) {
      entries.delete(key);
    },
  };
}

function makeHandler({ applications = createMemoryStore(), resumes = createMemoryStore() } = {}) {
  const handler = createApplicationsHandler({
    applicationStore: () => applications,
    resumeStore: () => resumes,
    activeJobs: () => activeJobs,
    createId: () => applicationId,
    clock: () => new Date("2025-01-02T03:04:05.000Z"),
  });
  return { handler, applications, resumes };
}

function makeForm(overrides = {}, resume) {
  const form = new FormData();
  const fields = {
    name: "Марія Коваленко",
    phone: "+421 900 123 456",
    email: "maria@example.com",
    direction: "production",
    comment: "Досвід роботи",
    vacancy_id: "current-offer",
    consent: "true",
    ...overrides,
  };
  for (const [key, value] of Object.entries(fields)) form.append(key, value);
  if (resume) form.append("resume", new Blob([resume.bytes]), resume.name);
  return form;
}

function postRequest(form, origin = "https://site.test") {
  return new Request("https://site.test/api/applications", {
    method: "POST",
    headers: origin ? { origin } : {},
    body: form,
  });
}

function createDocx(entries) {
  const localRecords = [];
  const centralRecords = [];
  let localOffset = 0;
  for (const [filename, content] of entries) {
    const name = Buffer.from(filename);
    const data = Buffer.from(content);
    const local = Buffer.alloc(30 + name.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    name.copy(local, 30);
    localRecords.push(local, data);

    const central = Buffer.alloc(46 + name.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(localOffset, 42);
    name.copy(central, 46);
    centralRecords.push(central);
    localOffset += local.length + data.length;
  }

  const centralDirectory = Buffer.concat(centralRecords);
  const endRecord = Buffer.alloc(22);
  endRecord.writeUInt32LE(0x06054b50, 0);
  endRecord.writeUInt16LE(entries.length, 8);
  endRecord.writeUInt16LE(entries.length, 10);
  endRecord.writeUInt32LE(centralDirectory.length, 12);
  endRecord.writeUInt32LE(localOffset, 16);
  return Buffer.concat([...localRecords, centralDirectory, endRecord]);
}

test("jobs and contact configuration expose only public, active data", () => {
  const now = Date.parse("2025-01-01T00:00:00.000Z");
  const jobs = getActiveJobs(now, [
    { id: "current", active: true },
    { id: "expired", active: true, expiresAt: "2024-12-31T23:59:59Z" },
    { id: "inactive", active: false },
  ]);
  assert.deepEqual(jobs.map((job) => job.id), ["current"]);
  assert.deepEqual(getPublicConfig({ email: "a@example.com", privateKey: "not public" }), {
    email: "a@example.com",
    phone: "",
    instagram: "",
    telegram: "",
  });
});

test("PDF and DOCX signatures are validated and the resume limit is 3 MiB", () => {
  assert.equal(MAX_RESUME_BYTES, 3 * 1024 * 1024);
  assert.equal(validateResume("resume.pdf", Buffer.from("%PDF-1.7\nbody")), ".pdf");
  const docx = createDocx([
    ["[Content_Types].xml", "<Types/>"],
    ["word/document.xml", "<document/>"],
  ]);
  assert.equal(validateResume("resume.docx", docx), ".docx");
  assert.throws(
    () => validateResume("resume.docx", createDocx([
      ["[Content_Types].xml", "<Types/>"],
      ["word/document.xml", "<document/>"],
      ["word/vbaProject.bin", "macro"],
    ])),
    RequestError,
  );
  assert.throws(() => validateResume("resume.pdf", Buffer.from("not pdf")), RequestError);
  assert.throws(
    () => validateResume("resume.docx", createDocx([["word/document.xml", "missing types"]])),
    RequestError,
  );
  assert.throws(() => validateResume("resume.pdf", Buffer.alloc(MAX_RESUME_BYTES + 1)), (error) => {
    assert.ok(error instanceof RequestError);
    assert.equal(error.status, 413);
    assert.equal(error.code, "file_too_large");
    return true;
  });
});

test("a valid application and resume return success only after both blobs are saved", async () => {
  const { handler, applications, resumes } = makeHandler();
  const response = await handler(postRequest(
    makeForm({}, { name: "resume.pdf", bytes: Buffer.from("%PDF-1.7\nresume") }),
  ));
  assert.equal(response.status, 201);
  assert.deepEqual(await response.json(), { saved: true });
  assert.equal(applications.entries.size, 1);
  assert.equal(resumes.entries.size, 1);
  const record = JSON.parse([...applications.entries.values()][0].toString("utf8"));
  assert.equal(record.name, "Марія Коваленко");
  assert.equal(record.resumeKey, `resumes/${applicationId}.pdf`);
  assert.equal(record.consentAt, "2025-01-02T03:04:05.000Z");
  assert.deepEqual([...resumes.entries.values()][0], Buffer.from("%PDF-1.7\nresume"));
});

test("failed application persistence rolls back the stored resume and never reports success", async (t) => {
  t.mock.method(console, "error", () => {});
  const resumes = createMemoryStore();
  const handler = createApplicationsHandler({
    applicationStore: () => ({
      async setJSON() {
        throw new Error("storage unavailable");
      },
    }),
    resumeStore: () => resumes,
    activeJobs: () => activeJobs,
    createId: () => applicationId,
  });
  const response = await handler(postRequest(
    makeForm({}, { name: "resume.pdf", bytes: Buffer.from("%PDF-1.7\nresume") }),
  ));
  assert.equal(response.status, 500);
  assert.deepEqual(await response.json(), { error: "save_failed" });
  assert.equal(resumes.entries.size, 0);
});

test("honeypot, missing consent, stale vacancies, and foreign origins are rejected", async () => {
  for (const { fields, origin, status, code } of [
    { fields: { website: "bot" }, status: 400, code: "invalid_submission" },
    { fields: { consent: "false" }, status: 400, code: "invalid_submission" },
    { fields: { vacancy_id: "closed" }, status: 400, code: "vacancy_unavailable" },
    { fields: { phone: "no phone digits" }, status: 400, code: "invalid_submission" },
    { fields: {}, origin: "https://other.test", status: 403, code: "origin_rejected" },
  ]) {
    const { handler, applications, resumes } = makeHandler();
    const response = await handler(postRequest(makeForm(fields), origin));
    assert.equal(response.status, status);
    assert.deepEqual(await response.json(), { error: code });
    assert.equal(applications.entries.size, 0);
    assert.equal(resumes.entries.size, 0);
  }
});

test("the endpoint rejects oversized request bodies and disallows other methods", async () => {
  assert.equal(MAX_REQUEST_BYTES, 4 * 1024 * 1024);
  const { handler } = makeHandler();
  const tooLarge = new Request("https://site.test/api/applications", {
    method: "POST",
    headers: { "content-type": "multipart/form-data; boundary=x" },
    body: Buffer.alloc(MAX_REQUEST_BYTES + 1),
  });
  const oversizedResponse = await handler(tooLarge);
  assert.equal(oversizedResponse.status, 413);
  assert.deepEqual(await oversizedResponse.json(), { error: "request_too_large" });

  const methodResponse = await handler(new Request("https://site.test/api/applications"));
  assert.equal(methodResponse.status, 405);
});

test("the endpoint rejects resumes over 3 MiB", async () => {
  const { handler, applications, resumes } = makeHandler();
  const response = await handler(postRequest(
    makeForm({}, { name: "resume.pdf", bytes: Buffer.alloc(MAX_RESUME_BYTES + 1, 0x41) }),
  ));
  assert.equal(response.status, 413);
  assert.deepEqual(await response.json(), { error: "file_too_large" });
  assert.equal(applications.entries.size, 0);
  assert.equal(resumes.entries.size, 0);
});

test("store names target site-wide records and resumes", () => {
  assert.equal(APPLICATIONS_STORE, "vp-applications");
  assert.equal(RESUMES_STORE, "vp-resumes");
});
