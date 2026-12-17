import { pathToFileURL } from "node:url";

// Read only the CI workflow's latest push run for the candidate commit. The
// workflow's overall conclusion may be red because the independent GUI job failed.
export async function verifyTuiRelease({ repository, sha, token, apiUrl = "https://api.github.com", fetchImpl = fetch }) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository ?? "") || !/^[a-f0-9]{40}$/.test(sha ?? "") || !token) {
    throw new Error("A repository, full commit SHA and GitHub token are required");
  }
  const base = `${apiUrl}/repos/${repository}`;
  async function getPages(path, key) {
    const items = [];
    for (let page = 1; page <= 10; page++) {
      const separator = path.includes("?") ? "&" : "?";
      const response = await fetchImpl(`${base}${path}${separator}per_page=100&page=${page}`, {
        headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" },
      });
      if (!response.ok) throw new Error(`GitHub API returned ${response.status}`);
      const body = await response.json();
      if (!Array.isArray(body[key])) throw new Error(`GitHub API response is missing ${key}`);
      items.push(...body[key]);
      if (body[key].length < 100) return items;
    }
    throw new Error("GitHub API result exceeds the pagination safety limit");
  }
  const runs = await getPages(`/actions/workflows/ci.yml/runs?event=push&head_sha=${sha}`, "workflow_runs");
  const matching = runs.filter(run => run.head_sha === sha && run.event === "push");
  matching.sort((a, b) => b.id - a.id);
  const run = matching[0];
  if (!run || !Number.isSafeInteger(run.id)) throw new Error(`No CI push run for ${sha}`);
  // A partial in-progress attempt cannot prove TUI was not selected for rerun.
  const jobs = await getPages(`/actions/runs/${run.id}/jobs?filter=all`, "jobs");
  if (!Number.isSafeInteger(run.run_attempt) || run.run_attempt < 1) throw new Error("Invalid CI attempt");
  if (jobs.some(job => !Number.isSafeInteger(job.run_attempt) || job.run_attempt > run.run_attempt)) {
    throw new Error("CI jobs do not match the observed run attempt");
  }
  const tui = jobs.filter(job => job.name === "tui");
  if (tui.some(job => !Number.isSafeInteger(job.id) || !Number.isSafeInteger(job.run_attempt))) {
    throw new Error("Invalid TUI job identity");
  }
  tui.sort((a, b) => b.run_attempt - a.run_attempt || b.id - a.id);
  const latestJobs = jobs.filter(job => job.run_attempt === run.run_attempt);
  if (!latestJobs.length || (tui[0]?.run_attempt !== run.run_attempt && run.status !== "completed")) {
    throw new Error("Latest CI attempt has not completed with a full job roster");
  }
  if (!tui[0] || tui[0].status !== "completed" || tui[0].conclusion !== "success") {
    throw new Error(`Required tui job for ${sha} is missing, pending or unsuccessful`);
  }
  return { runId: run.id, sha };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  verifyTuiRelease({ repository: process.env.GITHUB_REPOSITORY, sha: process.env.RELEASE_SHA, token: process.env.GITHUB_TOKEN })
    .then(({ runId, sha }) => console.log(`TUI passed for ${sha} in CI run ${runId}`))
    .catch(error => { console.error(error.message); process.exitCode = 1; });
}
