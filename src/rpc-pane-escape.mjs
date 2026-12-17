// An ordinary loading-screen return must not interrupt a handoff already in progress.
export function loadingReturnAction({ closing, returning }) {
  return closing || returning ? "busy" : "start";
}
