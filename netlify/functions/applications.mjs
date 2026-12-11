import { getStore } from "@netlify/blobs";
import {
  APPLICATIONS_STORE,
  BLOBS_REGION,
  RESUMES_STORE,
  RequestError,
  getActiveJobs,
  jsonResponse,
  parseApplicationForm,
  recordKey,
  resumeKey,
  validateSubmission,
  checkApplicationRateLimit,
} from "../lib/functions-shared.mjs";
import {
  appendCandidate,
  createGoogleClients,
  deleteDriveFile,
  readVacancies,
  uploadResume,
} from "../lib/google.mjs";

function getApplicationStore() {
  return getStore(APPLICATIONS_STORE, { region: BLOBS_REGION, consistency: "strong" });
}

function getResumeStore() {
  return getStore(RESUMES_STORE, { region: BLOBS_REGION, consistency: "strong" });
}

export function createApplicationsHandler({
  applicationStore = getApplicationStore,
  resumeStore = getResumeStore,
  activeJobs,
  googleClients = createGoogleClients(),
  googleUploadResume = uploadResume,
  googleAppendCandidate = appendCandidate,
  googleDeleteDriveFile = deleteDriveFile,
  checkRateLimit = checkApplicationRateLimit,
  createId = () => crypto.randomUUID().replaceAll("-", ""),
  clock = () => new Date(),
} = {}) {
  return async function applications(request) {
    if (request.method !== "POST") {
      return jsonResponse(405, { error: "method_not_allowed" });
    }
    try {
      if (!checkRateLimit(request)) {
        return jsonResponse(429, { error: "rate_limited" });
      }
      const requestUrl = new URL(request.url);
      const origin = request.headers.get("origin");
      if (origin) {
        let originUrl;
        try {
          originUrl = new URL(origin);
        } catch {
          throw new RequestError(403, "origin_rejected");
        }
        if (originUrl.origin !== requestUrl.origin) {
          throw new RequestError(403, "origin_rejected");
        }
      }
      const { fields, resume } = await parseApplicationForm(request);
      if ((fields.get("website") ?? "").trim()) {
        throw new RequestError(400, "invalid_submission");
      }
      let availableJobs;
      if (activeJobs) {
        availableJobs = await activeJobs();
      } else if (googleClients) {
        const googleJobs = await readVacancies(googleClients);
        availableJobs = googleJobs ? getActiveJobs(Date.now(), googleJobs) : getActiveJobs();
      } else {
        availableJobs = getActiveJobs();
      }
      const validated = validateSubmission(fields, resume, availableJobs);
      const submittedAt = clock().toISOString();
      const applicationId = createId();
      const storedResumeKey = validated.resumeExtension
        ? resumeKey(applicationId, validated.resumeExtension)
        : null;
      const record = {
        id: applicationId,
        name: validated.name,
        phone: validated.phone,
        email: validated.email,
        comment: validated.comment,
        direction: validated.direction,
        vacancy_id: validated.vacancyId,
        resumeKey: storedResumeKey,
        consentAt: submittedAt,
        submittedAt,
        language: fields.get("language") === "sk" ? "sk" : "ua",
      };

      let resumeWasStored = false;
      let applicationWasStored = false;
      let uploadedResume = null;
      try {
        if (storedResumeKey && resume) {
          const contentType = validated.resumeExtension === ".pdf"
            ? "application/pdf"
            : "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
          const result = await resumeStore().set(storedResumeKey, new Blob([resume.bytes], { type: contentType }), {
            onlyIfNew: true,
            metadata: {
              applicationId,
              contentType,
              submittedAt,
            },
          });
          if (!result.modified) throw new Error("Resume blob key already exists.");
          resumeWasStored = true;
        }
        const result = await applicationStore().setJSON(recordKey(applicationId), record, {
          onlyIfNew: true,
          metadata: { applicationId, submittedAt },
        });
        if (!result.modified) throw new Error("Application blob key already exists.");
        applicationWasStored = true;

        if (googleClients) {
          if (resume) {
            uploadedResume = await googleUploadResume(googleClients, {
              applicationId,
              name: resume.name,
              bytes: resume.bytes,
              contentType: validated.resumeExtension === ".pdf"
                ? "application/pdf"
                : "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            });
          }
          await googleAppendCandidate(googleClients, {
            id: applicationId,
            submittedAt,
            name: validated.name,
            phone: validated.phone,
            email: validated.email,
            comment: validated.comment,
            desiredDirection: validated.direction,
            vacancyId: validated.vacancyId,
            resumeFileId: uploadedResume?.id ?? "",
            resumeLink: uploadedResume?.link ?? "",
            consentAt: submittedAt,
            language: record.language,
            status: "new",
          });
        }
      } catch (error) {
        if (uploadedResume?.id) {
          try {
            await googleDeleteDriveFile(googleClients, uploadedResume.id);
          } catch (cleanupError) {
            console.error(`Unable to delete incomplete Google Drive resume ${uploadedResume.id}.`, cleanupError);
          }
        }
        if (resumeWasStored && storedResumeKey) {
          try {
            await resumeStore().delete(storedResumeKey);
          } catch (cleanupError) {
            console.error(`Unable to remove incomplete resume blob for application ${applicationId}.`, cleanupError);
          }
        }
        if (applicationWasStored) {
          try {
            await applicationStore().delete(recordKey(applicationId));
          } catch (cleanupError) {
            console.error(`Unable to remove incomplete application blob for application ${applicationId}.`, cleanupError);
          }
        }
        throw error;
      }
      return jsonResponse(201, { saved: true });
    } catch (error) {
      if (error instanceof RequestError) {
        return jsonResponse(error.status, { error: error.code });
      }
      console.error("Unable to save application to Netlify Blobs.", error);
      return jsonResponse(500, { error: "save_failed" });
    }
  };
}

export default createApplicationsHandler();
