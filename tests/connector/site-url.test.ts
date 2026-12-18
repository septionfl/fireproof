import { expect, test } from "vitest";

import { SiteUrlUnavailable, siteUrlOf, type SiteSources, type SourceFailure } from "../../src/connector/site-url";

type Asked = { query: string; variables: unknown };

type Atlassian = { sources: SiteSources; askedOfTheGateway: Asked[]; askedOfJira: number; gatewayFailures: SourceFailure[] };

const SITE_OF_THE_GATEWAY = { data: { tenantContexts: [{ hostName: "example.atlassian.net" }] } };
const SITE_OF_JIRA = { baseUrl: "https://jira.example.org", version: "1001.0.0-SNAPSHOT" };

// The GraphQL gateway of Atlassian and Jira, as api.asApp() reaches them, each with one answer.
function atlassian(gateway: () => Promise<Response>, jira: () => Promise<Response>): Atlassian {
  const reached: Atlassian = {
    askedOfTheGateway: [],
    askedOfJira: 0,
    gatewayFailures: [],
    sources: {
      requestGraph: (query, variables) => {
        reached.askedOfTheGateway.push({ query, variables });
        return gateway();
      },
      serverInfo: () => {
        reached.askedOfJira += 1;
        return jira();
      },
      gatewayGaveNoSite: (failure) => reached.gatewayFailures.push(failure),
    },
  };
  return reached;
}

function answering(body: unknown, status = 200): () => Promise<Response> {
  return () => Promise.resolve(Response.json(body, { status }));
}

test("the site is the host name of the tenant of the cloud id, over https, and Jira is not asked", async () => {
  const reached = atlassian(answering(SITE_OF_THE_GATEWAY), answering(SITE_OF_JIRA));

  expect(await siteUrlOf(reached.sources, "synthetic-cloud-id")).toBe("https://example.atlassian.net");

  expect(reached.askedOfTheGateway).toEqual([
    { query: "query ContextGuardSite($cloudIds: [ID!]!) { tenantContexts(cloudIds: $cloudIds) { hostName } }", variables: { cloudIds: ["synthetic-cloud-id"] } },
  ]);
  expect(reached.askedOfJira).toBe(0);
  expect(reached.gatewayFailures).toEqual([]);
});

// Decided 18 Dec: the gateway first, and the server info of Jira when the gateway gives no site.
// A host name becomes the start of every link, so only a host name is taken.
test.each<{ name: string; cloudId?: string; gateway: () => Promise<Response>; failure: SourceFailure }>([
  { name: "an answer that is no success", cloudId: "synthetic-cloud-id", gateway: answering({ message: "synthetic" }, 403), failure: { reason: "REQUEST_REFUSED", status: 403 } },
  { name: "errors and no data", cloudId: "synthetic-cloud-id", gateway: answering({ errors: [{ message: "synthetic" }] }), failure: { reason: "NO_HOST_NAME" } },
  { name: "no tenant", cloudId: "synthetic-cloud-id", gateway: answering({ data: { tenantContexts: [] } }), failure: { reason: "NO_HOST_NAME" } },
  { name: "a tenant that is null", cloudId: "synthetic-cloud-id", gateway: answering({ data: { tenantContexts: [null] } }), failure: { reason: "NO_HOST_NAME" } },
  {
    name: "a host name with a path",
    cloudId: "synthetic-cloud-id",
    gateway: answering({ data: { tenantContexts: [{ hostName: "example.atlassian.net/secure" }] } }),
    failure: { reason: "NO_HOST_NAME" },
  },
  { name: "a host name with a user", cloudId: "synthetic-cloud-id", gateway: answering({ data: { tenantContexts: [{ hostName: "user@example.org" }] } }), failure: { reason: "NO_HOST_NAME" } },
  { name: "a host name without a dot", cloudId: "synthetic-cloud-id", gateway: answering({ data: { tenantContexts: [{ hostName: "localhost" }] } }), failure: { reason: "NO_HOST_NAME" } },
  { name: "a request that throws", cloudId: "synthetic-cloud-id", gateway: () => Promise.reject(new TypeError("synthetic")), failure: { reason: "REQUEST_FAILED", error: "TypeError" } },
  // The name of an error is logged only when it is known.
  {
    name: "a request that throws an error whose name is an e-mail address",
    cloudId: "synthetic-cloud-id",
    gateway: () => Promise.reject(Object.assign(new Error("synthetic"), { name: "synthetic.person@example.org" })),
    failure: { reason: "REQUEST_FAILED", error: "UnexpectedError" },
  },
  { name: "no cloud id", gateway: answering(SITE_OF_THE_GATEWAY), failure: { reason: "NO_CLOUD_ID" } },
])("with $name of the gateway the site is the base URL of Jira, and the failure of the gateway is passed on", async ({ cloudId, gateway, failure }) => {
  const reached = atlassian(gateway, answering(SITE_OF_JIRA));

  expect(await siteUrlOf(reached.sources, cloudId)).toBe("https://jira.example.org");

  expect(reached.gatewayFailures).toEqual([failure]);
  expect(reached.askedOfJira).toBe(1);
});

test("without a cloud id the gateway is not asked", async () => {
  const reached = atlassian(answering(SITE_OF_THE_GATEWAY), answering(SITE_OF_JIRA));

  await siteUrlOf(reached.sources, undefined);

  expect(reached.askedOfTheGateway).toEqual([]);
});

test.each<{ name: string; jira: () => Promise<Response>; failure: SourceFailure }>([
  { name: "refuses", jira: answering({ message: "synthetic" }, 401), failure: { reason: "REQUEST_REFUSED", status: 401 } },
  { name: "gives no base URL", jira: answering({ version: "1001.0.0-SNAPSHOT" }), failure: { reason: "NO_BASE_URL" } },
  { name: "gives a base URL without https", jira: answering({ baseUrl: "http://jira.example.org" }), failure: { reason: "NO_BASE_URL" } },
  { name: "gives a base URL with a path", jira: answering({ baseUrl: "https://jira.example.org/browse/X-1" }), failure: { reason: "NO_BASE_URL" } },
  { name: "gives a base URL with a user", jira: answering({ baseUrl: "https://user@jira.example.org" }), failure: { reason: "NO_BASE_URL" } },
  { name: "throws", jira: () => Promise.reject(new RangeError("synthetic")), failure: { reason: "REQUEST_FAILED", error: "RangeError" } },
  {
    name: "throws an error whose name is an e-mail address",
    jira: () => Promise.reject(Object.assign(new Error("synthetic"), { name: "synthetic.person@example.org" })),
    failure: { reason: "REQUEST_FAILED", error: "UnexpectedError" },
  },
])("when the gateway gives no site and Jira $name, the site is unavailable and the error has both failures", async ({ jira, failure }) => {
  const reached = atlassian(answering({ data: { tenantContexts: [null] } }), jira);

  const unavailable: unknown = await siteUrlOf(reached.sources, "synthetic-cloud-id").catch((error: unknown) => error);

  expect(unavailable).toBeInstanceOf(SiteUrlUnavailable);
  expect(unavailable).toMatchObject({ name: "SiteUrlUnavailable", gateway: { reason: "NO_HOST_NAME" }, jira: failure });
});
