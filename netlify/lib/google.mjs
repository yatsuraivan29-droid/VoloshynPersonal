import { google } from "googleapis";
import { Readable } from "node:stream";

export const GOOGLE_VACANCIES_DEFAULT = "Vacancies";
export const GOOGLE_CANDIDATES_DEFAULT = "Candidates";
const VACANCY_COLUMNS = [
  "id",
  "active",
  "expiresAt",
  "category",
  "title",
  "city",
  "salary",
  "salaryType",
  "schedule",
  "housing",
  "shortDescription",
  "responsibilities",
  "requirements",
  "conditions",
];

function parseServiceAccountJson(value) {
  if (!value) return null;
  let parsed;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error("GOOGLE_SERVICE_ACCOUNT_JSON must contain valid JSON.");
  }
  if (!parsed?.client_email || !parsed?.private_key) {
    throw new Error("GOOGLE_SERVICE_ACCOUNT_JSON must contain client_email and private_key.");
  }
  return {
    ...parsed,
    private_key: parsed.private_key.replaceAll("\\n", "\n"),
  };
}

export function getGoogleConfig(env = process.env) {
  const credentials = parseServiceAccountJson(env.GOOGLE_SERVICE_ACCOUNT_JSON);
  const spreadsheetId = env.GOOGLE_SPREADSHEET_ID?.trim();
  const cvFolderId = env.GOOGLE_DRIVE_CV_FOLDER_ID?.trim();
  const vacanciesSheetName = env.GOOGLE_VACANCIES_SHEET_NAME?.trim() || GOOGLE_VACANCIES_DEFAULT;
  const candidatesSheetName = env.GOOGLE_CANDIDATES_SHEET_NAME?.trim() || GOOGLE_CANDIDATES_DEFAULT;
  return {
    configured: Boolean(credentials && spreadsheetId),
    credentials,
    spreadsheetId,
    cvFolderId,
    vacanciesSheetName,
    candidatesSheetName,
  };
}

export function createGoogleClients(config = getGoogleConfig()) {
  if (!config.configured) return null;
  const auth = new google.auth.GoogleAuth({
    credentials: config.credentials,
    scopes: [
      "https://www.googleapis.com/auth/spreadsheets",
      "https://www.googleapis.com/auth/drive.file",
    ],
  });
  return {
    config,
    sheets: google.sheets({ version: "v4", auth }),
    drive: google.drive({ version: "v3", auth }),
  };
}

function cleanText(value) {
  return String(value ?? "").trim();
}

function splitLocalized(value) {
  const text = cleanText(value);
  const separator = text.indexOf("/");
  if (separator < 0) return { ua: text, sk: "" };
  return {
    ua: text.slice(0, separator).trim(),
    sk: text.slice(separator + 1).trim(),
  };
}

function localizedValue(value) {
  return splitLocalized(value);
}

function localizedList(value) {
  const split = (value) => String(value ?? "")
    .split(/\r?\n/)
    .map((item) => item.trim())
    .filter(Boolean);
  const localized = splitLocalized(value);
  return {
    ua: split(localized.ua),
    sk: split(localized.sk),
  };
}

function activeValue(value) {
  const normalized = cleanText(value).toLowerCase();
  return ["true", "1", "yes", "y", "active", "активна", "активний"].includes(normalized);
}

export function vacancyFromSheetRow(row) {
  const expiresAt = cleanText(row.expiresAt);
  return {
    id: cleanText(row.id),
    active: activeValue(row.active),
    ...(expiresAt ? { expiresAt } : {}),
    category: cleanText(row.category),
    title: localizedValue(row.title),
    city: localizedValue(row.city),
    salary: localizedValue(row.salary),
    salaryType: localizedValue(row.salaryType),
    schedule: localizedValue(row.schedule),
    housing: localizedValue(row.housing),
    shortDescription: localizedValue(row.shortDescription),
    responsibilities: localizedList(row.responsibilities),
    requirements: localizedList(row.requirements),
    conditions: localizedList(row.conditions),
  };
}

export async function readVacancies(clients) {
  if (!clients) return null;
  const response = await clients.sheets.spreadsheets.values.get({
    spreadsheetId: clients.config.spreadsheetId,
    range: `${clients.config.vacanciesSheetName}!A:N`,
  });
  const [, ...rows] = response.data.values ?? [];
  return rows
    .map((values) => Object.fromEntries(VACANCY_COLUMNS.map((column, index) => [column, values[index] ?? ""])))
    .filter((row) => row.id)
    .map(vacancyFromSheetRow);
}

export async function uploadResume(clients, { applicationId, name, bytes, contentType }) {
  if (!clients) return null;
  if (!clients.config.cvFolderId) throw new Error("GOOGLE_DRIVE_CV_FOLDER_ID is not configured.");
  const extension = name.slice(name.lastIndexOf(".")).toLowerCase();
  const fileName = `${applicationId}${extension}`;
  const response = await clients.drive.files.create({
    supportsAllDrives: true,
    requestBody: {
      name: fileName,
      mimeType: contentType,
      parents: [clients.config.cvFolderId],
    },
    media: {
      mimeType: contentType,
      body: Readable.from([bytes]),
    },
    fields: "id,name,webViewLink",
  });
  return {
    id: response.data.id,
    name: response.data.name,
    link: response.data.webViewLink ?? "",
  };
}

export async function deleteDriveFile(clients, fileId) {
  if (!clients || !fileId) return;
  await clients.drive.files.delete({ fileId });
}

export async function appendCandidate(clients, candidate) {
  if (!clients) return;
  await clients.sheets.spreadsheets.values.append({
    spreadsheetId: clients.config.spreadsheetId,
    range: `${clients.config.candidatesSheetName}!A:M`,
    valueInputOption: "USER_ENTERED",
    insertDataOption: "INSERT_ROWS",
    requestBody: {
      values: [[
        candidate.id,
        candidate.submittedAt,
        candidate.name,
        candidate.phone,
        candidate.email,
        candidate.comment,
        candidate.desiredDirection,
        candidate.vacancyId,
        candidate.resumeFileId,
        candidate.resumeLink,
        candidate.consentAt,
        candidate.language,
        candidate.status,
      ]],
    },
  });
}
