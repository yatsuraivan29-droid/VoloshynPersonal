import { getPublicConfig, jsonResponse } from "../lib/functions-shared.mjs";

export default async function config(request) {
  if (request.method !== "GET") {
    return jsonResponse(405, { error: "method_not_allowed" });
  }
  try {
    return jsonResponse(200, getPublicConfig());
  } catch (error) {
    console.error("Unable to load public contact settings.", error);
    return jsonResponse(500, { error: "config_unavailable" });
  }
}
