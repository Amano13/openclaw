import { z } from "zod";
import { verifyReportMergePolicy } from "../pr-lib/merge-rest.mjs";
import type { RollupCheck } from "./watch-pr-ci-rollup.mts";

const id = z.number().int().positive();
const sha = z.string().regex(/^[0-9a-f]{40}$/u);
const repository = z.object({ id, full_name: z.string() });
const sourceRef = z.object({ sha, repo: z.object({ id }) });
const runSchema = z.object({
  id,
  workflow_id: id,
  check_suite_id: id,
  head_sha: sha,
  path: z.string(),
  event: z.literal("pull_request"),
  status: z.literal("completed"),
  conclusion: z.literal("cancelled"),
  run_attempt: z.literal(1),
  repository,
  head_repository: repository,
  pull_requests: z.tuple([
    z.object({ number: id, head: sourceRef, base: sourceRef.extend({ ref: z.literal("main") }) }),
  ]),
});
const steps = z
  .array(
    z.object({
      number: id,
      name: z.string(),
      status: z.literal("completed"),
      conclusion: z.enum(["success", "failure", "cancelled", "skipped"]),
    }),
  )
  .min(1);
const job = z.object({
  id,
  run_id: id,
  run_attempt: z.literal(1).optional(),
  head_sha: sha,
  name: z.string(),
  status: z.literal("completed"),
  conclusion: z.enum(["success", "skipped", "failure", "cancelled"]),
  steps: steps.or(z.tuple([])),
});
const artifact = z.object({
  id,
  name: z.string(),
  expired: z.literal(false),
  workflow_run: z.object({ id, head_sha: sha, repository_id: id, head_repository_id: id }),
});
const content = z.object({ type: z.literal("file"), path: z.string(), sha });
const path = ".github/workflows/macos-periphery.yml";
const one = <T,>(items: T[]) => (items.length === 1 ? items[0] : undefined);

export function proveMissingReport(
  check: RollupCheck,
  nodes: RollupCheck[],
  repo: string,
  pr: number,
  head: string,
  read: (endpoint: string) => unknown,
) {
  const runId = check.checkSuite?.workflowRun?.databaseId;
  if (
    check.kind !== "CheckRun" ||
    check.isRequired !== false ||
    check.status !== "COMPLETED" ||
    check.conclusion !== "FAILURE" ||
    !runId ||
    !check.databaseId ||
    check.checkSuite?.workflowRun?.event !== "pull_request" ||
    check.name !== "Intersect shared OpenClawKit dead code"
  ) {
    return false;
  }
  const currentRun = () => runSchema.parse(read(`actions/runs/${runId}`));
  const run = currentRun();
  const assignment = run.pull_requests[0];
  if (
    run.id !== runId ||
    run.path !== path ||
    run.head_sha !== head ||
    run.check_suite_id !== check.checkSuite.databaseId ||
    run.workflow_id !== check.checkSuite.workflowRun.workflow?.databaseId ||
    run.repository.full_name !== repo ||
    run.head_repository.full_name !== repo ||
    run.repository.id !== run.head_repository.id ||
    assignment.number !== pr ||
    assignment.head.sha !== head ||
    [assignment.head, assignment.base].some((ref) => ref.repo.id !== run.repository.id)
  ) {
    return false;
  }
  const workflowBlob = (ref: string) => content.parse(read(`contents/${path}?ref=${ref}`));
  const base = workflowBlob(assignment.base.sha),
    candidate = workflowBlob(head);
  if (base.path !== path || candidate.path !== path || base.sha !== candidate.sha) {
    return false;
  }
  const attempt = z
    .object({ total_count: id, jobs: z.array(job).max(100) })
    .parse(read(`actions/runs/${runId}/attempts/1/jobs?per_page=100`));
  if (
    attempt.jobs.length !== attempt.total_count ||
    new Set(attempt.jobs.map((j) => j.id)).size !== attempt.total_count
  ) {
    return false;
  }
  const suite = nodes.filter((node) => node.checkSuite?.databaseId === run.check_suite_id);
  if (
    suite.length !== attempt.total_count ||
    attempt.jobs.some((j) => {
      const n = one(suite.filter((node) => node.databaseId === j.id));
      return (
        !n ||
        n.name !== j.name ||
        n.status !== "COMPLETED" ||
        n.conclusion !== j.conclusion.toUpperCase() ||
        n.checkSuite?.workflowRun?.databaseId !== runId ||
        n.checkSuite.workflowRun.workflow?.databaseId !== run.workflow_id ||
        new Set(j.steps.map((s) => s.number)).size !== j.steps.length ||
        j.head_sha !== head ||
        j.run_id !== runId ||
        (j.conclusion !== "success" && n.isRequired !== false)
      );
    })
  ) {
    return false;
  }
  const consumer = one(attempt.jobs.filter((j) => j.conclusion === "failure"));
  const producer = one(attempt.jobs.filter((j) => j.conclusion === "cancelled"));
  if (
    consumer?.id !== check.databaseId ||
    !producer ||
    producer.name !== "Build iOS Periphery reports"
  ) {
    return false;
  }
  const at = (list: typeof consumer.steps, name: string, result: string) =>
    one(list.filter((s) => s.name === name))?.conclusion === result;
  const other = one(attempt.jobs.filter((j) => j.name === "Build macOS Periphery reports"));
  if (
    other?.conclusion !== "success" ||
    !at(other.steps, "Upload macOS consumer report", "success")
  ) {
    return false;
  }
  if (
    !at(producer.steps, "Build iOS consumer index", "cancelled") ||
    !at(producer.steps, "Upload iOS consumer report", "skipped") ||
    producer.steps.some((s) => s.conclusion === "failure") ||
    !at(consumer.steps, "Verify shared report artifacts", "failure") ||
    consumer.steps.filter((s) => s.conclusion === "failure" || s.conclusion === "cancelled")
      .length !== 1 ||
    !at(consumer.steps, "Download iOS consumer report", "skipped") ||
    !at(consumer.steps, "Download macOS consumer report", "skipped") ||
    !at(consumer.steps, "Intersect exact Swift identities", "skipped")
  ) {
    return false;
  }
  const inventory = z
    .object({ total_count: z.literal(1), artifacts: z.tuple([artifact]) })
    .parse(read(`actions/runs/${runId}/artifacts?per_page=100`));
  const mac = inventory.artifacts[0];
  if (
    mac.name !== `shared-periphery-macos-${runId}-1` ||
    mac.workflow_run.id !== runId ||
    mac.workflow_run.head_sha !== head ||
    mac.workflow_run.repository_id !== run.repository.id ||
    mac.workflow_run.head_repository_id !== run.repository.id
  ) {
    return false;
  }
  const checkRun = z
    .object({
      id,
      head_sha: sha,
      check_suite: z.object({ id }),
      app: z.object({ slug: z.literal("github-actions") }),
      output: z.object({ annotations_count: id.max(100) }),
    })
    .parse(read(`check-runs/${check.databaseId}`));
  if (
    checkRun.id !== check.databaseId ||
    checkRun.head_sha !== head ||
    checkRun.check_suite.id !== run.check_suite_id
  ) {
    return false;
  }
  const annotations = z
    .array(
      z.object({ annotation_level: z.enum(["notice", "warning", "failure"]), message: z.string() }),
    )
    .parse(read(`check-runs/${check.databaseId}/annotations?per_page=100`));
  return (
    annotations.length === checkRun.output.annotations_count &&
    one(annotations.filter((a) => a.annotation_level === "failure"))?.message ===
      `Unhandled error: Error: Unavailable shared-periphery-ios-${runId}-1 artifact (shared only; PR ${pr}, base ${assignment.base.sha}, head ${head})` &&
    JSON.stringify(currentRun()) === JSON.stringify(run)
  );
}

export function proveReportMergePolicy(
  repo: string,
  head: string,
  pr: number,
  query: (argv: string[]) => unknown,
) {
  const [owner, name] = repo.split("/");
  const review = z
    .object({
      data: z.object({
        repository: z.object({
          pullRequest: z.object({
            headRefOid: z.literal(head),
            reviewDecision: z.enum(["APPROVED"]).nullable(),
            reviewThreads: z.object({
              totalCount: z.number().int().nonnegative(),
              pageInfo: z.object({ hasNextPage: z.literal(false) }),
              nodes: z.array(z.object({ isResolved: z.literal(true) })),
            }),
          }),
        }),
      }),
      errors: z.never().optional(),
    })
    .parse(
      query([
        "api",
        "graphql",
        "-f",
        "query=query($owner:String!,$name:String!,$pr:Int!){repository(owner:$owner,name:$name){pullRequest(number:$pr){headRefOid reviewDecision reviewThreads(first:100){totalCount pageInfo{hasNextPage} nodes{isResolved}}}}}",
        "-f",
        `owner=${owner}`,
        "-f",
        `name=${name}`,
        "-F",
        `pr=${pr}`,
      ]),
    ).data.repository.pullRequest;
  return (
    review.reviewThreads.nodes.length === review.reviewThreads.totalCount &&
    verifyReportMergePolicy(
      { host: "github.com", nameWithOwner: repo },
      head,
      review.reviewDecision,
      query,
    )
  );
}
