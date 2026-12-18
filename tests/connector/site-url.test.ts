import { expect, test } from "vitest";

import { SiteUrlUnavailable, siteUrlOf } from "../../src/connector/site-url";

type Asked = { query: string; variables: unknown };

// The GraphQL gateway of Atlassian, as api.asApp().requestGraph reaches it.
function gatewayAnswering(body: unknown, status = 200): { asked: Asked[]; requestGraph: (query: string, variables: Record<string, unknown>) => Promise<Response> } {
  const asked: Asked[] = [];
  return {
    asked,
    requestGraph: (query, variables) => {
      asked.push({ query, variables });
      return Promise.resolve(Response.json(body, { status }));
    },
  };
}

test("the site is the host name of the tenant of the cloud id, over https", async () => {
  const gateway = gatewayAnswering({ data: { tenantContexts: [{ hostName: "example.atlassian.net" }] } });

  expect(await siteUrlOf(gateway.requestGraph, "synthetic-cloud-id")).toBe("https://example.atlassian.net");

  expect(gateway.asked).toEqual([
    { query: "query ContextGuardSite($cloudIds: [ID!]!) { tenantContexts(cloudIds: $cloudIds) { hostName } }", variables: { cloudIds: ["synthetic-cloud-id"] } },
  ]);
});

test("without a cloud id the gateway is not asked", async () => {
  const gateway = gatewayAnswering({});

  await expect(siteUrlOf(gateway.requestGraph, undefined)).rejects.toMatchObject({ name: "SiteUrlUnavailable", reason: "NO_CLOUD_ID" });
  expect(gateway.asked).toEqual([]);
});

test("an answer that is no success names its status", async () => {
  const refusal: unknown = await siteUrlOf(gatewayAnswering({ message: "synthetic" }, 403).requestGraph, "synthetic-cloud-id").catch((error: unknown) => error);

  expect(refusal).toBeInstanceOf(SiteUrlUnavailable);
  expect(refusal).toMatchObject({ reason: "REQUEST_REFUSED", status: 403 });
});

// A host name becomes the start of every link, so only a host name is taken.
test.each([
  { name: "errors and no data", body: { errors: [{ message: "synthetic" }] } },
  { name: "no tenant", body: { data: { tenantContexts: [] } } },
  { name: "a tenant that is null", body: { data: { tenantContexts: [null] } } },
  { name: "a host name with a path", body: { data: { tenantContexts: [{ hostName: "example.atlassian.net/secure" }] } } },
  { name: "a host name with a user", body: { data: { tenantContexts: [{ hostName: "user@example.org" }] } } },
  { name: "a host name without a dot", body: { data: { tenantContexts: [{ hostName: "localhost" }] } } },
])("an answer with $name gives no site", async ({ body }) => {
  await expect(siteUrlOf(gatewayAnswering(body).requestGraph, "synthetic-cloud-id")).rejects.toMatchObject({ name: "SiteUrlUnavailable", reason: "NO_HOST_NAME" });
});
