import { z } from "zod";

import { knownNameOf } from "./error-name";

// Why a source gave no site: the step, the HTTP status of an answer that was no success, or the
// name of an error that the request threw, when that name is known. Nothing of an
// answer is in it.
export type SourceFailure = {
  reason: "NO_CLOUD_ID" | "REQUEST_FAILED" | "REQUEST_REFUSED" | "NO_HOST_NAME" | "NO_BASE_URL";
  status?: number;
  error?: string;
};

// Neither source gave the site of the installation, so no link can be built.
export class SiteUrlUnavailable extends Error {
  readonly gateway: SourceFailure;
  readonly jira: SourceFailure;

  constructor(gateway: SourceFailure, jira: SourceFailure) {
    super(`the site of the installation is not known: ${gateway.reason} from the gateway, ${jira.reason} from Jira`);
    this.name = "SiteUrlUnavailable";
    this.gateway = gateway;
    this.jira = jira;
  }
}

type Answer = { ok: boolean; status: number; json(): Promise<unknown> };

// What the connector asks as the app (api.asApp() of @forge/api): the GraphQL gateway of
// Atlassian, and GET /rest/api/3/serverInfo of Jira. gatewayGaveNoSite is told when Jira is asked
// because the gateway gave no site, so that a log shows which source a site came from.
export type SiteSources = {
  requestGraph: (query: string, variables: Record<string, unknown>) => Promise<Answer>;
  serverInfo: () => Promise<Answer>;
  gatewayGaveNoSite: (failure: SourceFailure) => void;
};

type Found = { url: string } | { failure: SourceFailure };

// The variable is not null, which fits the argument whether the schema has it as [ID!] or [ID!]!.
const SITE_QUERY = "query ContextGuardSite($cloudIds: [ID!]!) { tenantContexts(cloudIds: $cloudIds) { hostName } }";

// The site becomes the start of every link, so it is taken only when it is a host name, or
// https and a host name with nothing after it.
const HOST_NAME = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/i;
const BASE_URL = /^https:\/\/[a-z0-9-]+(\.[a-z0-9-]+)+$/i;

const GatewayAnswerSchema = z.object({
  data: z.object({ tenantContexts: z.tuple([z.object({ hostName: z.string().regex(HOST_NAME) })], z.unknown()) }),
});
const ServerInfoSchema = z.object({ baseUrl: z.string().regex(BASE_URL) });

// An answer that is no success, or a request that throws, is a failure of the source and not of
// the sync: the other source is asked then, and the failure reaches the log.
async function bodyOf(request: () => Promise<Answer>): Promise<{ body: unknown } | { failure: SourceFailure }> {
  try {
    const answer = await request();
    return answer.ok ? { body: await answer.json() } : { failure: { reason: "REQUEST_REFUSED", status: answer.status } };
  } catch (error) {
    return { failure: { reason: "REQUEST_FAILED", error: knownNameOf(error) } };
  }
}

async function siteOfTheGateway(requestGraph: SiteSources["requestGraph"], cloudId: string | undefined): Promise<Found> {
  if (cloudId === undefined) {
    return { failure: { reason: "NO_CLOUD_ID" } };
  }
  const answered = await bodyOf(() => requestGraph(SITE_QUERY, { cloudIds: [cloudId] }));
  if ("failure" in answered) {
    return answered;
  }
  const answer = GatewayAnswerSchema.safeParse(answered.body);
  return answer.success ? { url: `https://${answer.data.data.tenantContexts[0].hostName.toLowerCase()}` } : { failure: { reason: "NO_HOST_NAME" } };
}

async function siteOfJira(serverInfo: SiteSources["serverInfo"]): Promise<Found> {
  const answered = await bodyOf(serverInfo);
  if ("failure" in answered) {
    return answered;
  }
  const answer = ServerInfoSchema.safeParse(answered.body);
  return answer.success ? { url: answer.data.baseUrl.toLowerCase() } : { failure: { reason: "NO_BASE_URL" } };
}

// The base of the links. A function of a connector is not given the site (the context of a
// resolver has siteUrl; the app context has the cloud id only). Decided 18 Dec: the GraphQL
// gateway of Atlassian is asked for the host name of the cloud id, and when it gives none, Jira
// is asked for its base URL. Neither is egress, and neither needs a scope that the app lacks.
export async function siteUrlOf({ requestGraph, serverInfo, gatewayGaveNoSite }: SiteSources, cloudId: string | undefined): Promise<string> {
  const ofTheGateway = await siteOfTheGateway(requestGraph, cloudId);
  if ("url" in ofTheGateway) {
    return ofTheGateway.url;
  }
  gatewayGaveNoSite(ofTheGateway.failure);
  const ofJira = await siteOfJira(serverInfo);
  if ("url" in ofJira) {
    return ofJira.url;
  }
  throw new SiteUrlUnavailable(ofTheGateway.failure, ofJira.failure);
}

// A failure as one text of a log line.
export function textOf({ reason, status, error }: SourceFailure): string {
  return [reason, status, error].filter((part) => part !== undefined).join(" ");
}
