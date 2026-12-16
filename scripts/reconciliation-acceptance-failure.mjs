const safeIdentifier = value => typeof value === "string"
  && /^[A-Za-z][A-Za-z0-9_.:-]{0,79}$/.test(value) ? value : undefined;

const stages = new Set([
  "configuration",
  "state_read",
  "reconciliation_request",
  "pass_observer",
  "result_write",
]);
const profiles = new Set(["antonio", "home", "work"]);

export function sanitizedAcceptanceFailure(error, context = {}) {
  const stage = stages.has(context.stage) ? context.stage : "acceptance";
  const failure = stage === "state_read"
    ? "reconciliation_state_read_failed"
    : stage === "reconciliation_request"
      ? "reconciliation_request_failed"
      : "reconciliation_acceptance_failed";
  const details = {};
  let current = error;
  for (let depth = 0; depth < 3 && current && typeof current === "object"; depth += 1) {
    details.errorName ||= safeIdentifier(current.name);
    details.errorCode ||= safeIdentifier(current.Code) || safeIdentifier(current.code);
    details.httpStatus ||= Number.isInteger(current.$metadata?.httpStatusCode)
      && current.$metadata.httpStatusCode >= 100 && current.$metadata.httpStatusCode <= 599
      ? current.$metadata.httpStatusCode
      : undefined;
    current = current.cause;
  }
  return {
    failure,
    context: {
      stage,
      ...(profiles.has(context.profile) ? { profile: context.profile } : {}),
      ...details,
    },
  };
}
