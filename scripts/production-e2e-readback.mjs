import { buildProjectMappingIndex } from "../dist/mapping-comments.js";
import { uniqueProjectTaskMapping, uniqueProjectTaskMappingForEvent } from "./production-e2e-assertions.mjs";

/** Read one complete, fresh project-comment inventory and derive all exact
 * mapping evidence for this observation from the same provider snapshot. */
export async function readProjectMappingSnapshot(todoist, projectId, eventId, taskId) {
  const comments = await todoist.listProjectComments(projectId, true);
  const index = buildProjectMappingIndex(comments);
  const entries = index.parsed.filter(entry => entry.payload.projectId === projectId
    && entry.payload.taskId === taskId);
  let entry;
  let error;
  try {
    entry = eventId
      ? uniqueProjectTaskMappingForEvent(index, projectId, eventId, taskId)
      : uniqueProjectTaskMapping(index, projectId, taskId);
  } catch (failure) {
    error = failure;
  }
  return {
    mapping: entry?.payload,
    comment: entry?.comment,
    entries,
    error,
  };
}
