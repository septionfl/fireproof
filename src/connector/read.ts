import type { KvLike } from "../adapters/kv-types";
import { openKvsRepository, StoredValueError } from "../adapters/kvs-repo";
import { getAssessmentView } from "../app/assessment";
import type { FindingForGraph } from "./map";
import type { PrefixKv } from "./ports";

// The connector never writes the data of the app. Its repository gets a storage that refuses every
// write, so this does not rest on which methods of the repository it calls.
export class AppDataIsReadOnly extends Error {
  readonly key: string;

  constructor(key: string) {
    super(`the connector does not write ${key}`);
    this.name = "AppDataIsReadOnly";
    this.key = key;
  }
}

export type ReadDeps = { kv: PrefixKv; now: () => string; siteUrl: () => Promise<string> };

// unreadableFindings: the findings of assessments left out because of the form of a finding id.
export type FindingsOfTheSite = { findings: FindingForGraph[]; unreadableProjects: number; unreadableFindings: number };

type FindingsOfAProject = Pick<FindingsOfTheSite, "findings" | "unreadableFindings">;

// The data of a project is under v1:p:<projectId>:, and a project id is digits
// (src/resolvers/auth.ts). The keys of the connector and of the CI gate are outside that prefix.
const KEYS_OF_THE_PROJECTS = "v1:p:";
const PROJECT_OF_A_KEY = /^v1:p:(\d+):/;

// A finding id becomes part of a document id and of a storage key, yet a stored assessment takes
// any text as the id. This is the form that an import gives and the resolvers take.
const FINDING_ID = /^f_[0-9a-f]{32}$/;

function withoutWrites(kv: KvLike): KvLike {
  return {
    get: (key) => kv.get(key),
    set: (key) => Promise.reject(new AppDataIsReadOnly(key)),
    delete: (key) => Promise.reject(new AppDataIsReadOnly(key)),
  };
}

// The one exception to taking the project from the context of a request: a sync has no context and
// storage has no list of the projects, so the projects are those that keys name, also keys of
// generations before a reset.
async function projectIdsOf(kv: PrefixKv): Promise<string[]> {
  const keys = await kv.keysWithPrefix(KEYS_OF_THE_PROJECTS);
  return [...new Set(keys.flatMap((key) => PROJECT_OF_A_KEY.exec(key)?.[1] ?? []))].sort();
}

async function findingsOfProject(kv: KvLike, projectId: string, siteUrl: string, now: () => string): Promise<FindingsOfAProject> {
  // Only a reset draws a new generation, and the connector never resets.
  const repo = await openKvsRepository(kv, projectId, () => {
    throw new AppDataIsReadOnly(`v1:p:${projectId}:generation`);
  });
  const findings: FindingForGraph[] = [];
  let unreadableFindings = 0;
  for (const { id, mappings } of await repo.listAssessments()) {
    // The view reads each finding under a key that holds its id, and Forge storage refuses a key
    // with a character outside its set, which would end the read of every project. So such an
    // assessment is left out and its findings are counted. A view gives findings only under the ids
    // of their keys.
    if (mappings.some((mapping) => !FINDING_ID.test(mapping.findingId))) {
      unreadableFindings += mappings.length;
      continue;
    }
    // Plan refinement 28: the verdict that the page shows now, not the recorded one.
    const view = await getAssessmentView({ repo, now }, id);
    if (view === undefined) {
      continue;
    }
    const { assessment } = view;
    findings.push(
      ...(await Promise.all(
        view.findings.map(async ({ finding, live }) => ({
          projectId,
          siteUrl,
          assessmentCreatedAt: assessment.createdAt,
          finding,
          verdict: live.verdict,
          checkRuns: await repo.listCheckRuns(finding.id),
        })),
      )),
    );
  }
  return { findings, unreadableFindings };
}

// A project with a stored value that cannot be read is counted and left out, as its
// page shows no finding either. Any other error ends the read, also a failure of the storage,
// so the sync fails and is tried again.
export async function findingsOfEveryProject({ kv, now, siteUrl }: ReadDeps): Promise<FindingsOfTheSite> {
  const projectIds = await projectIdsOf(kv);
  if (projectIds.length === 0) {
    return { findings: [], unreadableProjects: 0, unreadableFindings: 0 };
  }
  const site = await siteUrl();
  const appData = withoutWrites(kv);
  const findings: FindingForGraph[] = [];
  let unreadableProjects = 0;
  let unreadableFindings = 0;
  for (const projectId of projectIds) {
    try {
      const ofTheProject = await findingsOfProject(appData, projectId, site, now);
      findings.push(...ofTheProject.findings);
      unreadableFindings += ofTheProject.unreadableFindings;
    } catch (error) {
      if (!(error instanceof StoredValueError)) {
        throw error;
      }
      unreadableProjects += 1;
    }
  }
  return { findings, unreadableProjects, unreadableFindings };
}
