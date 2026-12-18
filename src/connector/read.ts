import type { KvLike } from "../adapters/kv-types";
import { openKvsRepository, StoredValueError } from "../adapters/kvs-repo";
import { getAssessmentView } from "../app/assessment";
import type { FindingForGraph } from "./map";
import type { PrefixKv } from "./ports";

// The connector reads the data of the app and writes none of it. The repository that it
// opens is given a storage that refuses a write, so that this does not rest on which methods of
// the repository the connector calls.
export class AppDataIsReadOnly extends Error {
  readonly key: string;

  constructor(key: string) {
    super(`the connector does not write ${key}`);
    this.name = "AppDataIsReadOnly";
    this.key = key;
  }
}

export type ReadDeps = { kv: PrefixKv; now: () => string; siteUrl: () => Promise<string> };

// unreadableFindings: the findings of the assessments that were left out because of the id of a
// finding.
export type FindingsOfTheSite = { findings: FindingForGraph[]; unreadableProjects: number; unreadableFindings: number };

type FindingsOfAProject = Pick<FindingsOfTheSite, "findings" | "unreadableFindings">;

// Every key of the app begins with v1:p:<projectId>:, and the id of a project is
// digits.
const KEYS_OF_THE_PROJECTS = "v1:p:";
const PROJECT_OF_A_KEY = /^v1:p:(\d+):/;

// The id of a finding becomes part of the id of its
// document and of the key that it is read under, and the schema of a stored assessment takes any
// text as the id. The form is the one that an import gives and that the resolvers take
// (FindingIdSchema of src/resolvers/handlers.ts).
const FINDING_ID = /^f_[0-9a-f]{32}$/;

function withoutWrites(kv: KvLike): KvLike {
  return {
    get: (key) => kv.get(key),
    set: (key) => Promise.reject(new AppDataIsReadOnly(key)),
    delete: (key) => Promise.reject(new AppDataIsReadOnly(key)),
  };
}


// The exception to the rule that the project comes from the context of a request: no person asks for a sync, so there is no context, and the storage holds no list of
// the projects. The projects are the ones that a key names. The query gives every key of the app,
// also those of generations before a reset, which is the price of having no list.
async function projectIdsOf(kv: PrefixKv): Promise<string[]> {
  const keys = await kv.keysWithPrefix(KEYS_OF_THE_PROJECTS);
  return [...new Set(keys.flatMap((key) => PROJECT_OF_A_KEY.exec(key)?.[1] ?? []))].sort();
}

async function findingsOfProject(kv: KvLike, projectId: string, siteUrl: string, now: () => string): Promise<FindingsOfAProject> {
  // The id of a new generation is drawn by a reset only, which the connector never asks for.
  const repo = await openKvsRepository(kv, projectId, () => {
    throw new AppDataIsReadOnly(`v1:p:${projectId}:generation`);
  });
  const findings: FindingForGraph[] = [];
  let unreadableFindings = 0;
  for (const { id, mappings } of await repo.listAssessments()) {
    // The view reads every finding that the
    // assessment names, under a key that holds the id of that finding, and Forge storage refuses
    // a key with a character outside its set: one such id ended the read of every project. So
    // the ids are looked at before the view is asked for. An assessment that names a finding by
    // an id of another form is not read, and every finding that it names is counted. The
    // repository gives a finding only under the id of its key (src/adapters/kvs-repo.ts), so
    // every finding of a view that is read has an id of the form.
    if (mappings.some((mapping) => !FINDING_ID.test(mapping.findingId))) {
      unreadableFindings += mappings.length;
      continue;
    }
    // Plan refinement 28: the verdict is the one that the page of the assessment shows now, and
    // not the one that the finding recorded.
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

// Every finding of every project of the site, as the mapper takes it. A project with a
// stored value that cannot be read is counted and left out, as its page shows no
// finding either; the other projects are read. Any other error ends the read.
// That is also so when the storage itself fails, which
// says nothing of what the project holds; the sync then fails and is tried again.
// An assessment that names a finding by an id of another form than the app gives is left out, and
// its findings are counted.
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
