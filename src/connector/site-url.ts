import { z } from "zod";

type Reason = "NO_CLOUD_ID" | "REQUEST_REFUSED" | "NO_HOST_NAME";

// The site of the installation could not be found, so no link can be built. reason and
// status say at which step, and hold nothing of an answer.
export class SiteUrlUnavailable extends Error {
  readonly reason: Reason;
  readonly status: number | undefined;

  constructor(reason: Reason, status?: number) {
    super(`the site of the installation is not known: ${reason}`);
    this.name = "SiteUrlUnavailable";
    this.reason = reason;
    this.status = status;
  }
}

// What api.asApp().requestGraph of @forge/api is, as far as it is used here.
type RequestGraph = (query: string, variables: Record<string, unknown>) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

// The variable is not null, which fits the argument whether the schema has it as [ID!] or [ID!]!.
const SITE_QUERY = "query ContextGuardSite($cloudIds: [ID!]!) { tenantContexts(cloudIds: $cloudIds) { hostName } }";

// The host name becomes the start of every link, so it is taken only when it is a host name.
const HOST_NAME = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/i;

const SiteAnswerSchema = z.object({
  data: z.object({ tenantContexts: z.tuple([z.object({ hostName: z.string().regex(HOST_NAME) })], z.unknown()) }),
});

// The base of the links. A function of a connector is not given the site (the context of a
// resolver has siteUrl; the app context has the cloud id only), so the GraphQL gateway of
// Atlassian is asked for the host name of the cloud id. That is no egress and no call of Jira.
export async function siteUrlOf(requestGraph: RequestGraph, cloudId: string | undefined): Promise<string> {
  if (cloudId === undefined) {
    throw new SiteUrlUnavailable("NO_CLOUD_ID");
  }
  const response = await requestGraph(SITE_QUERY, { cloudIds: [cloudId] });
  if (!response.ok) {
    throw new SiteUrlUnavailable("REQUEST_REFUSED", response.status);
  }
  const answer = SiteAnswerSchema.safeParse(await response.json());
  if (!answer.success) {
    throw new SiteUrlUnavailable("NO_HOST_NAME");
  }
  return `https://${answer.data.data.tenantContexts[0].hostName.toLowerCase()}`;
}
