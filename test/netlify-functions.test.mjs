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
  validateSubmission,
} from "../netlify/lib/functions-shared.mjs";
import { createApplicationsHandler } from "../netlify/functions/applications.mjs";
import { createJobsHandler } from "../netlify/functions/jobs.mjs";
import {
  appendCandidate,
  deleteDriveFile,
  readVacancies,
  uploadResume,
  vacancyFromSheetRow,
  getGoogleConfig,
} from "../netlify/lib/google.mjs";
import {
  APPLICATION_RATE_LIMIT_MAX,
  checkApplicationRateLimit,
} from "../netlify/lib/functions-shared.mjs";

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
    googleClients: null,
    checkRateLimit: () => true,
    createId: () => applicationId,
    clock: () => new Date("2025-01-02T03:04:05.000Z"),
  });
  return { handler, applications, resumes };
}

function makeForm(overrides = {}, resume) {
  const form = new FormData();
  const fields = {
    name: "Maria Kovalenko",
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

test("submission validation accepts Latin names and multilingual comments", () => {
  const validFields = {
    name: "John O'Connor",
    phone: "+421 (900) 123-456",
    email: "john@example.com",
    direction: "production",
    comment: "",
    vacancy_id: "current-offer",
    consent: "true",
  };
  const validate = (overrides = {}) => validateSubmission(
    new Map(Object.entries({ ...validFields, ...overrides })),
    null,
    activeJobs,
  );

  assert.equal(validate().name, "John O'Connor");
  assert.equal(validate({ name: "Ľudovít Štúr" }).name, "Ľudovít Štúr");
  assert.equal(validate({ phone: "(+421) 900 123-456" }).phone, "(+421) 900 123-456");
  assert.equal(validate({ comment: "Маю досвід роботи та готовий до переїзду." }).comment,
    "Маю досвід роботи та готовий до переїзду.");
  assert.equal(validate({ comment: "Mám pracovné skúsenosti a môžem nastúpiť." }).comment,
    "Mám pracovné skúsenosti a môžem nastúpiť.");

  assert.throws(() => validate({ name: "Марія Коваленко" }), (error) => error.code === "invalid_name");
  assert.throws(() => validate({ phone: "+421 abc 123" }), (error) => error.code === "invalid_phone");
  assert.throws(() => validate({ phone: "+421 (900 123-456" }), (error) => error.code === "invalid_phone");
  assert.throws(() => validate({ email: "not-an-email" }), (error) => error.code === "invalid_email");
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
  assert.equal(record.name, "Maria Kovalenko");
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
    { fields: { consent: "false" }, status: 400, code: "invalid_consent" },
    { fields: { vacancy_id: "closed" }, status: 400, code: "vacancy_unavailable" },
    { fields: { phone: "no phone digits" }, status: 400, code: "invalid_phone" },
    { fields: { name: "Марія Коваленко" }, status: 400, code: "invalid_name" },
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

test("Google vacancy rows split all bilingual text columns into the frontend shape", () => {
  const vacancy = vacancyFromSheetRow({
    id: "job-1",
    active: "TRUE",
    expiresAt: "2027-12-31",
    category: "production",
    title: "Оператор / Operátor",
    city: "Братислава / Bratislava",
    salary: "1200 / 1200",
    salaryType: "на місяць / mesačne",
    schedule: "Денна зміна / Denná smena",
    housing: "Житло / Ubytovanie",
    shortDescription: "Короткий опис / Stručný opis",
    responsibilities: "Перше\nДруге / Prvá\nDruhá",
    requirements: "Досвід / Skúsenosti",
    conditions: "Оплата\nСтраховка / Výplata\nPoistenie",
  });
  assert.equal(vacancy.id, "job-1");
  assert.equal(vacancy.active, true);
  assert.equal(vacancy.category, "production");
  assert.deepEqual(vacancy.title, { ua: "Оператор", sk: "Operátor" });
  assert.deepEqual(vacancy.city, { ua: "Братислава", sk: "Bratislava" });
  assert.deepEqual(vacancy.salary, { ua: "1200", sk: "1200" });
  assert.deepEqual(vacancy.salaryType, { ua: "на місяць", sk: "mesačne" });
  assert.deepEqual(vacancy.schedule, { ua: "Денна зміна", sk: "Denná smena" });
  assert.deepEqual(vacancy.housing, { ua: "Житло", sk: "Ubytovanie" });
  assert.deepEqual(vacancy.shortDescription, { ua: "Короткий опис", sk: "Stručný opis" });
  assert.deepEqual(vacancy.responsibilities, {
    ua: ["Перше", "Друге"],
    sk: ["Prvá", "Druhá"],
  });
  assert.deepEqual(vacancy.requirements, { ua: ["Досвід"], sk: ["Skúsenosti"] });
  assert.deepEqual(vacancy.conditions, {
    ua: ["Оплата", "Страховка"],
    sk: ["Výplata", "Poistenie"],
  });
});

test("Google Sheets Vacancies reads the fixed 14-column bilingual layout", async () => {
  const headers = [
    "id", "active", "expiresAt", "category", "title", "city", "salary",
    "salaryType", "schedule", "housing", "shortDescription",
    "responsibilities", "requirements", "conditions",
  ];
  const row = [
    "job-1", "TRUE", "2027-12-31", "production",
    "Оператор / Operátor", "Братислава / Bratislava", "1200 / 1200",
    "на місяць / mesačne", "Денна зміна / Denná smena",
    "Житло / Ubytovanie", "Опис UA / Opis SK",
    "Перше\nДруге / Prvá\nDruhá", "Досвід / Skúsenosti",
    "Оплата\nСтраховка / Výplata\nPoistenie",
  ];
  let request;
  const clients = {
    config: { spreadsheetId: "sheet-id", vacanciesSheetName: "Vacancies" },
    sheets: {
      spreadsheets: {
        values: {
          async get(args) {
            request = args;
            return { data: { values: [headers, row] } };
          },
        },
      },
    },
  };
  const [vacancy] = await readVacancies(clients);
  assert.equal(request.range, "Vacancies!A:N");
  assert.equal(row.length, 14);
  assert.equal(vacancy.id, "job-1");
  assert.equal(vacancy.active, true);
  assert.equal(vacancy.expiresAt, "2027-12-31");
  assert.equal(vacancy.category, "production");

  for (const [field, ua, sk] of [
    ["title", "Оператор", "Operátor"],
    ["city", "Братислава", "Bratislava"],
    ["salary", "1200", "1200"],
    ["salaryType", "на місяць", "mesačne"],
    ["schedule", "Денна зміна", "Denná smena"],
    ["housing", "Житло", "Ubytovanie"],
    ["shortDescription", "Опис UA", "Opis SK"],
  ]) {
    assert.deepEqual(vacancy[field], { ua, sk });
  }
  assert.deepEqual(vacancy.responsibilities, { ua: ["Перше", "Друге"], sk: ["Prvá", "Druhá"] });
  assert.deepEqual(vacancy.requirements, { ua: ["Досвід"], sk: ["Skúsenosti"] });
  assert.deepEqual(vacancy.conditions, {
    ua: ["Оплата", "Страховка"],
    sk: ["Výplata", "Poistenie"],
  });
});

test("jobs handler reads and filters vacancies from the Google client", async () => {
  const googleClients = { configured: true };
  const handler = createJobsHandler({
    googleClients,
    now: () => Date.parse("2025-01-01T00:00:00Z"),
    readJobs: async (clients) => {
      assert.equal(clients, googleClients);
      return [
        { id: "active", active: true },
        { id: "expired", active: true, expiresAt: "2024-12-31T00:00:00Z" },
        { id: "inactive", active: false },
      ];
    },
  });
  const response = await handler(new Request("https://site.test/api/jobs"));
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).map((job) => job.id), ["active"]);
});

test("Google credentials support escaped private-key newlines without exposing credentials", () => {
  const config = getGoogleConfig({
    GOOGLE_SERVICE_ACCOUNT_JSON: JSON.stringify({
      client_email: "test@example.iam.gserviceaccount.com",
      private_key: "line-one\\nline-two",
    }),
    GOOGLE_SPREADSHEET_ID: "sheet-id",
  });
  assert.equal(config.configured, true);
  assert.equal(config.credentials.private_key, "line-one\nline-two");
  assert.equal(config.spreadsheetId, "sheet-id");
});

test("Drive resume upload stays private and targets the CV folder", async () => {
  let createArgs;
  const clients = {
    config: { cvFolderId: "cv-folder-id" },
    drive: {
      files: {
        async create(args) {
          createArgs = args;
          return { data: { id: "file-id", name: "application-id.pdf", webViewLink: "https://drive.test/file" } };
        },
      },
    },
  };
  const result = await uploadResume(clients, {
    applicationId: "application-id",
    name: "resume.pdf",
    bytes: Buffer.from("%PDF"),
    contentType: "application/pdf",
  });
  assert.equal(result.id, "file-id");
  assert.equal(createArgs.requestBody.parents[0], "cv-folder-id");
  assert.equal(createArgs.supportsAllDrives, true);
  assert.equal(createArgs.requestBody.name, "application-id.pdf");
  assert.equal(createArgs.requestBody.mimeType, "application/pdf");
  assert.equal(createArgs.requestBody.permissions, undefined);
});

test("Candidate append writes all fields to the configured sheet", async () => {
  let appendArgs;
  const clients = {
    config: { spreadsheetId: "sheet-id", candidatesSheetName: "Candidates" },
    sheets: {
      spreadsheets: {
        values: {
          async append(args) {
            appendArgs = args;
          },
        },
      },
    },
  };
  await appendCandidate(clients, {
    id: "application-id",
    submittedAt: "2025-01-02T03:04:05Z",
    name: "Test Candidate",
    phone: "+421 900",
    email: "test@example.com",
    comment: "Test comment",
    desiredDirection: "production",
    vacancyId: "job-1",
    resumeFileId: "file-id",
    resumeLink: "https://drive.test/file",
    consentAt: "2025-01-02T03:04:05Z",
    language: "ua",
    status: "new",
  });
  assert.equal(appendArgs.spreadsheetId, "sheet-id");
  assert.equal(appendArgs.range, "Candidates!A:M");
  assert.deepEqual(appendArgs.requestBody.values[0], [
    "application-id",
    "2025-01-02T03:04:05Z",
    "Test Candidate",
    "+421 900",
    "test@example.com",
    "Test comment",
    "production",
    "job-1",
    "file-id",
    "https://drive.test/file",
    "2025-01-02T03:04:05Z",
    "ua",
    "new",
  ]);
});

test("Google application mocks write a PDF candidate and remove Drive file on Sheets failure", async (t) => {
  const applications = createMemoryStore();
  const resumes = createMemoryStore();
  let candidate;
  let deletedFileId;
  const googleClients = { configured: true };
  const handler = createApplicationsHandler({
    applicationStore: () => applications,
    resumeStore: () => resumes,
    googleClients,
    activeJobs: () => activeJobs,
    checkRateLimit: () => true,
    googleUploadResume: async (clients, payload) => {
      assert.equal(clients, googleClients);
      assert.equal(payload.applicationId, applicationId);
      return { id: "file-id", name: "application.pdf", link: "https://drive.test/file" };
    },
    googleAppendCandidate: async (clients, payload) => {
      assert.equal(clients, googleClients);
      candidate = payload;
    },
    googleDeleteDriveFile: async (clients, fileId) => {
      assert.equal(clients, googleClients);
      deletedFileId = fileId;
    },
    createId: () => applicationId,
    clock: () => new Date("2025-01-02T03:04:05.000Z"),
  });
  const success = await handler(postRequest(
    makeForm({ language: "sk" }, { name: "resume.pdf", bytes: Buffer.from("%PDF-1.7\nresume") }),
  ));
  assert.equal(success.status, 201);
  assert.equal(candidate.resumeFileId, "file-id");
  assert.equal(candidate.resumeLink, "https://drive.test/file");
  assert.equal(candidate.status, "new");
  assert.equal(candidate.language, "sk");
  assert.equal(deletedFileId, undefined);

  const failedApplications = createMemoryStore();
  const failedResumes = createMemoryStore();
  const loggedErrors = [];
  const failedHandler = createApplicationsHandler({
    applicationStore: () => failedApplications,
    resumeStore: () => failedResumes,
    googleClients,
    activeJobs: () => activeJobs,
    checkRateLimit: () => true,
    googleUploadResume: async () => ({ id: "file-id", name: "application.pdf", link: "https://drive.test/file" }),
    googleAppendCandidate: async () => {
      const error = new Error("Candidate write failed.");
      error.response = {
        status: 403,
        data: {
          error: {
            message: "Candidate write failed.",
            errors: [{ reason: "insufficientPermissions", domain: "global", message: "Write access denied." }],
          },
        },
      };
      throw error;
    },
    googleDeleteDriveFile: async (clients, fileId) => {
      deletedFileId = fileId;
    },
    createId: () => applicationId,
  });
  t.mock.method(console, "error", (...args) => loggedErrors.push(args));
  const failed = await failedHandler(postRequest(
    makeForm({}, { name: "resume.pdf", bytes: Buffer.from("%PDF-1.7\nresume") }),
  ));
  assert.equal(failed.status, 500);
  assert.equal(deletedFileId, "file-id");
  assert.equal(failedApplications.entries.size, 0);
  assert.equal(failedResumes.entries.size, 0);
  const serializedLog = JSON.stringify(loggedErrors);
  assert.match(serializedLog, /google_sheets_candidate_append/u);
  assert.match(serializedLog, /insufficientPermissions/u);
  assert.match(serializedLog, /upstreamStatus":403/u);
  assert.doesNotMatch(serializedLog, /Maria|maria@example\.com|resume\.pdf/u);
});

test("application rate limit rejects repeated direct Function calls", () => {
  const request = new Request("https://site.test/.netlify/functions/applications", {
    headers: { "x-nf-client-connection-ip": "rate-limit-test-ip" },
  });
  for (let index = 0; index < APPLICATION_RATE_LIMIT_MAX; index += 1) {
    assert.equal(checkApplicationRateLimit(request), true);
  }
  assert.equal(checkApplicationRateLimit(request), false);
});

test("DOCX and no-resume applications are written without public Drive access", async () => {
  const docx = createDocx([
    ["[Content_Types].xml", "<Types/>"],
    ["word/document.xml", "<document/>"],
  ]);
  for (const resume of [
    null,
    { name: "resume.docx", bytes: docx },
  ]) {
    const applications = createMemoryStore();
    const resumes = createMemoryStore();
    let candidate;
    let uploadCalled = false;
    const googleClients = { configured: true };
    const handler = createApplicationsHandler({
      applicationStore: () => applications,
      resumeStore: () => resumes,
      googleClients,
      activeJobs: () => activeJobs,
      checkRateLimit: () => true,
      googleUploadResume: async () => {
        uploadCalled = true;
        return { id: "private-file-id", name: "application.docx", link: "https://drive.test/private" };
      },
      googleAppendCandidate: async (clients, payload) => {
        candidate = payload;
      },
      createId: () => applicationId,
    });
    const response = await handler(postRequest(makeForm({}, resume)));
    assert.equal(response.status, 201);
    assert.equal(candidate.status, "new");
    assert.equal(candidate.resumeFileId, resume ? "private-file-id" : "");
    assert.equal(candidate.resumeLink, resume ? "https://drive.test/private" : "");
    assert.equal(uploadCalled, Boolean(resume));
  }
});

test("Google Drive upload failure removes temporary Blobs and reports save failure", async (t) => {
  const applications = createMemoryStore();
  const resumes = createMemoryStore();
  const loggedErrors = [];
  const handler = createApplicationsHandler({
    applicationStore: () => applications,
    resumeStore: () => resumes,
    googleClients: { configured: true },
    activeJobs: () => activeJobs,
    checkRateLimit: () => true,
    googleUploadResume: async () => {
      const error = new Error("Permission denied for maria@example.com +421 900 123 456 Bearer ya29.test-secret.");
      error.response = {
        status: 403,
        data: {
          error: {
            message: "Maria Kovalenko maria@example.com +421 900 123 456 private comment resume.pdf %PDF-1.7 private CV content.",
            errors: [{
              reason: "insufficientFilePermissions",
              domain: "global",
              message: "Maria Kovalenko maria@example.com +421 900 123 456 resume.pdf %PDF-1.7 private CV content.",
            }, {
              reason: { privateData: "Maria Kovalenko" },
              domain: "global value",
              message: "private comment",
            }, {
              reason: "r".repeat(101),
              domain: "drive.googleapis.com",
            }],
          },
        },
      };
      throw error;
    },
    createId: () => applicationId,
  });
  t.mock.method(console, "error", (...args) => loggedErrors.push(args));
  const response = await handler(postRequest(
    makeForm({}, { name: "resume.pdf", bytes: Buffer.from("%PDF-1.7\nresume") }),
  ));
  assert.equal(response.status, 500);
  assert.deepEqual(await response.json(), { error: "save_failed" });
  assert.equal(applications.entries.size, 0);
  assert.equal(resumes.entries.size, 0);
  const serializedLog = JSON.stringify(loggedErrors);
  const loggedDetails = loggedErrors[0][1];
  assert.match(serializedLog, /google_drive_upload/u);
  assert.match(serializedLog, /upstreamStatus":403/u);
  assert.deepEqual(Object.keys(loggedDetails).sort(), ["errors", "stage", "upstreamStatus"]);
  assert.deepEqual(loggedDetails.errors, [
    { reason: "insufficientFilePermissions", domain: "global" },
    {},
    { domain: "drive.googleapis.com" },
  ]);
  assert.doesNotMatch(
    serializedLog,
    /Maria Kovalenko|maria@example\.com|\+421 900 123 456|private comment|resume\.pdf|%PDF-1\.7|private CV content/u,
  );
  for (const entry of loggedDetails.errors) {
    for (const value of Object.values(entry)) {
      assert.ok(value.length <= 100);
      assert.match(value, /^[A-Za-z0-9._-]+$/u);
    }
  }
});

test("Google configuration failures are logged by stage without leaking error text", async (t) => {
  const loggedErrors = [];
  const handler = createApplicationsHandler({
    applicationStore: () => createMemoryStore(),
    resumeStore: () => createMemoryStore(),
    googleClientFactory: () => {
      throw new Error("private key configuration details");
    },
    activeJobs: () => activeJobs,
    checkRateLimit: () => true,
  });
  t.mock.method(console, "error", (...args) => loggedErrors.push(args));
  const response = await handler(postRequest(makeForm()));
  assert.equal(response.status, 500);
  assert.deepEqual(await response.json(), { error: "save_failed" });
  const serializedLog = JSON.stringify(loggedErrors);
  assert.match(serializedLog, /google_configuration/u);
  assert.doesNotMatch(serializedLog, /private key configuration details|Maria|maria@example\.com/u);
});
