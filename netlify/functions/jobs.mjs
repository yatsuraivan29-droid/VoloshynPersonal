import { createGoogleClients, readVacancies } from "../lib/google.mjs";
import { getActiveJobs, jsonResponse } from "../lib/functions-shared.mjs";

export function createJobsHandler({ googleClients = createGoogleClients(), readJobs = readVacancies, now = Date.now } = {}) {
  return async function jobs(request) {
    if (request.method !== "GET") {
      return jsonResponse(405, { error: "method_not_allowed" });
    }
    try {
      if (googleClients) {
        const googleJobs = await readJobs(googleClients);
        if (googleJobs) return jsonResponse(200, getActiveJobs(now(), googleJobs));
      }
      return jsonResponse(200, getActiveJobs(now()));
    } catch (error) {
      console.error("Unable to load vacancy data.", error);
      return jsonResponse(500, { error: "jobs_unavailable" });
    }
  };
}

export default createJobsHandler();
