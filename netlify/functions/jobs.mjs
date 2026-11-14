import { getActiveJobs, jsonResponse } from "../lib/functions-shared.mjs";

export default async function jobs(request) {
  if (request.method !== "GET") {
    return jsonResponse(405, { error: "method_not_allowed" });
  }
  try {
    return jsonResponse(200, getActiveJobs());
  } catch (error) {
    console.error("Unable to load public vacancy data.", error);
    return jsonResponse(500, { error: "jobs_unavailable" });
  }
}
