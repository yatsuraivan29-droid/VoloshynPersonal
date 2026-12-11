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

function safeErrorStatus(error) {
  const status = Number(error?.response?.status ?? error?.status);
  return Number.isInteger(status) && status >= 400 && status <= 599 ? status : undefined;
}

function safeGoogleErrorCode(value) {
  if (
    typeof value !== "string"
    || value.length === 0
    || value.length > 100
    || !/^[A-Za-z0-9._-]+$/u.test(value)
  ) {
    return undefined;
  }
  return value;
}

function googleErrorDetails(error) {
  const errors = error?.errors ?? error?.response?.data?.error?.errors ?? [];
  return {
    ...(safeErrorStatus(error) ? { upstreamStatus: safeErrorStatus(error) } : {}),
    errors: Array.isArray(errors)
      ? errors.slice(0, 5).map((entry) => {
        const reason = safeGoogleErrorCode(entry?.reason);
        const domain = safeGoogleErrorCode(entry?.domain);
        return {
          ...(reason ? { reason } : {}),
          ...(domain ? { domain } : {}),
        };
      })
      : [],
  };
}

export function createApplicationsHandler({
  applicationStore = getApplicationStore,
  resumeStore = getResumeStore,
  activeJobs,
  googleClients,
  googleClientFactory = createGoogleClients,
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
    let stage = "rate_limit";
    let failedStage;
    let clients = googleClients;
    try {
      if (!checkRateLimit(request)) {
        return jsonResponse(429, { error: "rate_limited" });
      }
      stage = "origin_validation";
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
      stage = "form_parsing";
      const { fields, resume } = await parseApplicationForm(request);
      if ((fields.get("website") ?? "").trim()) {
        throw new RequestError(400, "invalid_submission");
      }
      if (clients === undefined) {
        stage = "google_configuration";
        clients = googleClientFactory();
      }
      let availableJobs;
      if (activeJobs) {
        stage = "vacancy_validation";
        availableJobs = await activeJobs();
      } else if (clients) {
        stage = "google_sheets_vacancies";
        const googleJobs = await readVacancies(clients);
        availableJobs = googleJobs ? getActiveJobs(Date.now(), googleJobs) : getActiveJobs();
      } else {
        availableJobs = getActiveJobs();
      }
      stage = "form_validation";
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
          stage = "netlify_blobs_resume_write";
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
        stage = "netlify_blobs_application_write";
        const result = await applicationStore().setJSON(recordKey(applicationId), record, {
          onlyIfNew: true,
          metadata: { applicationId, submittedAt },
        });
        if (!result.modified) throw new Error("Application blob key already exists.");
        applicationWasStored = true;

        if (clients) {
          if (resume) {
            stage = "google_drive_upload";
            uploadedResume = await googleUploadResume(clients, {
              applicationId,
              name: resume.name,
              bytes: resume.bytes,
              contentType: validated.resumeExtension === ".pdf"
                ? "application/pdf"
                : "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            });
          }
          stage = "google_sheets_candidate_append";
          await googleAppendCandidate(clients, {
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
        failedStage = stage;
        if (uploadedResume?.id) {
          try {
            await googleDeleteDriveFile(clients, uploadedResume.id);
          } catch {
            console.error("Application cleanup failed.", { stage: "google_drive_cleanup" });
          }
        }
        if (resumeWasStored && storedResumeKey) {
          try {
            await resumeStore().delete(storedResumeKey);
          } catch {
            console.error("Application cleanup failed.", { stage: "netlify_blobs_resume_cleanup" });
          }
        }
        if (applicationWasStored) {
          try {
            await applicationStore().delete(recordKey(applicationId));
          } catch {
            console.error("Application cleanup failed.", { stage: "netlify_blobs_application_cleanup" });
          }
        }
        throw error;
      }
      return jsonResponse(201, { saved: true });
    } catch (error) {
      if (error instanceof RequestError) {
        return jsonResponse(error.status, { error: error.code });
      }
      console.error("Application submission failed.", {
        stage: failedStage ?? stage,
        ...((failedStage ?? stage).startsWith("google_") ? googleErrorDetails(error) : {}),
      });
      return jsonResponse(500, { error: "save_failed" });
    }
  };
}

export default createApplicationsHandler();
