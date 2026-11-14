import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { getStore } from "@netlify/blobs";
import {
  APPLICATIONS_STORE,
  BLOBS_REGION,
  RESUMES_STORE,
} from "../netlify/lib/functions-shared.mjs";

function openStore(name) {
  const siteID = process.env.NETLIFY_SITE_ID;
  const token = process.env.NETLIFY_AUTH_TOKEN;
  if (!siteID || !token) {
    throw new Error("Set NETLIFY_SITE_ID and NETLIFY_AUTH_TOKEN in your shell environment.");
  }
  return getStore(name, {
    siteID,
    token,
    region: BLOBS_REGION,
    consistency: "strong",
  });
}

function applicationIdFromKey(key) {
  const match = /^applications\/([a-f0-9]{32})\.json$/u.exec(key);
  if (!match) throw new Error(`Unexpected application blob key: ${key}`);
  return match[1];
}

function resumeKeyFromRecord(record, applicationId) {
  if (!record.resumeKey) return null;
  const match = /^resumes\/([a-f0-9]{32}\.(?:pdf|docx))$/u.exec(record.resumeKey);
  if (!match || !record.resumeKey.startsWith(`resumes/${applicationId}.`)) {
    throw new Error(`Invalid resume reference in application ${applicationId}.`);
  }
  return record.resumeKey;
}

async function listApplications(store) {
  const { blobs } = await store.list({ prefix: "applications/" });
  return blobs
    .map(({ key }) => ({ id: applicationIdFromKey(key), key }))
    .sort((left, right) => left.id.localeCompare(right.id));
}

async function confirm(prompt, expected) {
  const terminal = createInterface({ input: stdin, output: stdout });
  try {
    return (await terminal.question(prompt)) === expected;
  } finally {
    terminal.close();
  }
}

async function list() {
  const store = openStore(APPLICATIONS_STORE);
  for (const { id, key } of await listApplications(store)) {
    const record = await store.get(key, { type: "json", consistency: "strong" });
    if (!record) throw new Error(`Application record disappeared while listing: ${id}`);
    console.log(`${id}\t${record.submittedAt}\t${record.name}`);
  }
}

async function show(applicationId) {
  if (!/^[a-f0-9]{32}$/u.test(applicationId ?? "")) {
    throw new Error("Provide an application ID consisting of 32 lowercase hexadecimal characters.");
  }
  const record = await openStore(APPLICATIONS_STORE).get(
    `applications/${applicationId}.json`,
    { type: "json", consistency: "strong" },
  );
  if (!record) throw new Error(`Application ${applicationId} was not found.`);
  console.log(JSON.stringify(record, null, 2));
}

async function exportData(directory) {
  if (!directory) throw new Error("Provide a destination directory for the export.");
  const output = path.resolve(directory);
  const applicationDirectory = path.join(output, "applications");
  const resumeDirectory = path.join(output, "resumes");
  const applicationStore = openStore(APPLICATIONS_STORE);
  const resumeStore = openStore(RESUMES_STORE);
  await mkdir(applicationDirectory, { recursive: true, mode: 0o700 });
  await mkdir(resumeDirectory, { recursive: true, mode: 0o700 });

  let exported = 0;
  for (const { id, key } of await listApplications(applicationStore)) {
    const record = await applicationStore.get(key, { type: "json", consistency: "strong" });
    if (!record) throw new Error(`Application ${id} disappeared during export.`);
    const resumeKey = resumeKeyFromRecord(record, id);
    await writeFile(
      path.join(applicationDirectory, `${id}.json`),
      `${JSON.stringify(record, null, 2)}\n`,
      { flag: "wx", mode: 0o600 },
    );
    if (resumeKey) {
      const resume = await resumeStore.get(resumeKey, {
        type: "arrayBuffer",
        consistency: "strong",
      });
      if (!resume) throw new Error(`Resume blob is missing for application ${id}.`);
      await writeFile(path.join(output, resumeKey), Buffer.from(resume), {
        flag: "wx",
        mode: 0o600,
      });
    }
    exported += 1;
  }
  console.log(`Exported ${exported} application(s) to ${output}`);
}

async function deleteOne(applicationId) {
  if (!/^[a-f0-9]{32}$/u.test(applicationId ?? "")) {
    throw new Error("Provide an application ID consisting of 32 lowercase hexadecimal characters.");
  }
  const applicationStore = openStore(APPLICATIONS_STORE);
  const applicationKey = `applications/${applicationId}.json`;
  const record = await applicationStore.get(applicationKey, {
    type: "json",
    consistency: "strong",
  });
  if (!record) throw new Error(`Application ${applicationId} was not found.`);
  const resumeKey = resumeKeyFromRecord(record, applicationId);
  if (!await confirm(`Type ${applicationId} to permanently delete this application and its resume: `, applicationId)) {
    console.log("Deletion cancelled.");
    return;
  }
  if (resumeKey) await openStore(RESUMES_STORE).delete(resumeKey);
  await applicationStore.delete(applicationKey);
  console.log(`Deleted application ${applicationId}.`);
}

async function deleteAll() {
  const applicationStore = openStore(APPLICATIONS_STORE);
  const resumeStore = openStore(RESUMES_STORE);
  const applications = await listApplications(applicationStore);
  const { blobs: resumes } = await resumeStore.list({ prefix: "resumes/" });
  if (!await confirm(
    `Type DELETE ALL to permanently delete ${applications.length} application(s) and ${resumes.length} resume(s): `,
    "DELETE ALL",
  )) {
    console.log("Deletion cancelled.");
    return;
  }
  for (const { key } of resumes) await resumeStore.delete(key);
  for (const { key } of applications) await applicationStore.delete(key);
  console.log(`Deleted ${applications.length} application(s) and ${resumes.length} resume(s).`);
}

const [command, ...arguments_] = process.argv.slice(2);
try {
  switch (command) {
    case "list":
      await list();
      break;
    case "show":
      await show(arguments_[0]);
      break;
    case "export":
      await exportData(arguments_[0]);
      break;
    case "delete":
      await deleteOne(arguments_[0]);
      break;
    case "delete-all":
      await deleteAll();
      break;
    default:
      throw new Error("Usage: node scripts/blobs-admin.mjs <list|show|export|delete|delete-all> [id|directory]");
  }
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
