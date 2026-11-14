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
} from "../lib/functions-shared.mjs";

function getApplicationStore() {
  return getStore(APPLICATIONS_STORE, { region: BLOBS_REGION, consistency: "strong" });
}

function getResumeStore() {
  return getStore(RESUMES_STORE, { region: BLOBS_REGION, consistency: "strong" });
}

export function createApplicationsHandler({
  applicationStore = getApplicationStore,
  resumeStore = getResumeStore,
  activeJobs = getActiveJobs,
  createId = () => crypto.randomUUID().replaceAll("-", ""),
  clock = () => new Date(),
} = {}) {
  return async function applications(request) {
    if (request.method !== "POST") {
      return jsonResponse(405, { error: "method_not_allowed" });
    }
    try {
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
      const validated = validateSubmission(fields, resume, activeJobs());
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
      };

      let resumeWasStored = false;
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
      } catch (error) {
        if (resumeWasStored && storedResumeKey) {
          try {
            await resumeStore().delete(storedResumeKey);
          } catch (cleanupError) {
            console.error(`Unable to remove incomplete resume blob for application ${applicationId}.`, cleanupError);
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
