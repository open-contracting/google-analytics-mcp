import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import { assertAllowed, camelize, createClient, describeError, propertyName, ToolError } from "../src/ga.ts";
import { mockFetch } from "./helpers.ts";

const ADMIN = "https://analyticsadmin.googleapis.com";
const DATA = "https://analyticsdata.googleapis.com";

afterEach(() => {
  mock.restoreAll();
});

describe("assertAllowed", () => {
  for (const [method, url] of [
    ["GET", `${ADMIN}/v1beta/accountSummaries`],
    ["GET", `${ADMIN}/v1beta/accountSummaries?pageSize=200&pageToken=abc`],
    ["GET", `${ADMIN}/v1beta/properties/123`],
    ["GET", `${ADMIN}/v1beta/properties/123/googleAdsLinks`],
    ["GET", `${ADMIN}/v1alpha/properties/123/reportingDataAnnotations`],
    ["GET", `${DATA}/v1beta/properties/123/metadata`],
    ["POST", `${DATA}/v1beta/properties/123:runReport`],
    ["POST", `${DATA}/v1beta/properties/123:runRealtimeReport`],
    ["POST", `${DATA}/v1alpha/properties/123:runFunnelReport`],
    ["POST", `${DATA}/v1alpha/properties/123:runReport`],
  ] as const) {
    it(`allows ${method} ${url}`, () => {
      assertAllowed(method, url);
    });
  }

  for (const [method, url] of [
    ["PATCH", `${ADMIN}/v1beta/properties/123`],
    ["PUT", `${ADMIN}/v1beta/properties/123`],
    ["DELETE", `${ADMIN}/v1beta/properties/123`],
    ["POST", `${ADMIN}/v1beta/properties/123`],
    ["POST", `${ADMIN}/v1alpha/properties/123/reportingDataAnnotations`],
    ["POST", `${ADMIN}/v1beta/properties/123/googleAdsLinks`],
    ["GET", `${ADMIN}/v1beta/properties/123/customDimensions`],
    ["GET", `${ADMIN}/v1beta/properties/123/../../accounts/1`],
    ["GET", `${ADMIN}/v1beta/properties/abc`],
    ["GET", "http://analyticsadmin.googleapis.com/v1beta/accountSummaries"],
    ["GET", "https://analyticsadmin.googleapis.com.example.com/v1beta/accountSummaries"],
    ["GET", "https://example.com/v1beta/accountSummaries"],
    ["POST", `${DATA}/v1beta/properties/123:batchRunReports`],
    ["POST", `${DATA}/v1beta/properties/123:runReport/extra`],
    ["GET", `${DATA}/v1beta/properties/123:runReport`],
  ] as const) {
    it(`rejects ${method} ${url}`, () => {
      assert.throws(() => assertAllowed(method, url), ToolError);
    });
  }

  it("rejects before any network call", async () => {
    const calls = mockFetch();
    const client = createClient(async () => "token");
    await assert.rejects(client.get(`${ADMIN}/v1beta/properties/123/customDimensions`), /allowlist/);
    assert.equal(calls.length, 0);
  });
});

describe("propertyName", () => {
  for (const [value, expected] of [
    [123, "properties/123"],
    ["123", "properties/123"],
    [" properties/123 ", "properties/123"],
  ] as const) {
    it(`accepts ${JSON.stringify(value)}`, () => {
      assert.equal(propertyName(value), expected);
    });
  }

  for (const value of ["", "abc", "properties/", "123/../456", "accounts/123", undefined]) {
    it(`rejects ${JSON.stringify(value)}`, () => {
      assert.throws(() => propertyName(value), ToolError);
    });
  }

  it("explains measurement IDs", () => {
    assert.throws(() => propertyName("G-ABC123"), /measurement ID/);
  });
});

describe("camelize", () => {
  it("converts keys but not values", () => {
    assert.deepEqual(
      camelize({ field_name: "customEvent:form_id", in_list_filter: { values: ["a_b"] }, and_group: [] }),
      { fieldName: "customEvent:form_id", inListFilter: { values: ["a_b"] }, andGroup: [] },
    );
  });
});

describe("describeError", () => {
  it("explains quota errors", () => {
    const message = describeError(429, { error: { status: "RESOURCE_EXHAUSTED", message: "Exhausted." } });
    assert.match(message, /quota exceeded/);
    assert.match(message, /Try again later/);
    assert.match(message, /date range/);
  });

  it("explains quota errors with another HTTP status", () => {
    assert.match(describeError(403, { error: { status: "RESOURCE_EXHAUSTED" } }), /quota exceeded/);
  });

  it("explains missing access", () => {
    const message = describeError(403, { error: { status: "PERMISSION_DENIED", message: "Denied." } }, "properties/9");
    assert.match(message, /does not have access to property 9/);
    assert.match(message, /get_account_summaries/);
  });

  it("explains disabled APIs", () => {
    const body = { error: { status: "PERMISSION_DENIED", details: [{ reason: "SERVICE_DISABLED" }] } };
    assert.match(describeError(403, body), /not enabled/);
  });

  it("passes other errors through", () => {
    const body = { error: { status: "INVALID_ARGUMENT", message: "Field foo is not a valid dimension." } };
    assert.equal(
      describeError(400, body),
      "Google Analytics API error (INVALID_ARGUMENT): Field foo is not a valid dimension.",
    );
  });
});

describe("createClient", () => {
  it("sends the access token and a camelCase body", async () => {
    const calls = mockFetch({ json: { rows: [] } });
    const client = createClient(async () => "token");
    await client.post(`${DATA}/v1beta/properties/1:runReport`, { date_ranges: [{ start_date: "today" }] });
    assert.equal(calls[0]?.headers.authorization, "Bearer token");
    assert.deepEqual(calls[0]?.body, { dateRanges: [{ startDate: "today" }] });
  });

  it("follows page tokens", async () => {
    const calls = mockFetch(
      { json: { accountSummaries: [{ name: "a" }], nextPageToken: "next" } },
      { json: { accountSummaries: [{ name: "b" }] } },
    );
    const client = createClient(async () => "token");
    assert.deepEqual(await client.list(`${ADMIN}/v1beta/accountSummaries`, "accountSummaries"), [
      { name: "a" },
      { name: "b" },
    ]);
    assert.deepEqual(
      calls.map((call) => call.url),
      [
        `${ADMIN}/v1beta/accountSummaries?pageSize=200`,
        `${ADMIN}/v1beta/accountSummaries?pageSize=200&pageToken=next`,
      ],
    );
  });

  it("refreshes the token once on a 401", async () => {
    const calls = mockFetch({ status: 401, json: {} }, { json: { name: "properties/1" } });
    const client = createClient(async (force?: boolean) => (force ? "new" : "old"));
    assert.deepEqual(await client.get(`${ADMIN}/v1beta/properties/1`), { name: "properties/1" });
    assert.deepEqual(
      calls.map((call) => call.headers.authorization),
      ["Bearer old", "Bearer new"],
    );
  });

  it("raises a tool error for a failed response", async () => {
    mockFetch({ status: 429, json: { error: { status: "RESOURCE_EXHAUSTED", message: "Exhausted." } } });
    const client = createClient(async () => "token");
    await assert.rejects(client.post(`${DATA}/v1beta/properties/1:runReport`, {}), /quota exceeded/);
  });
});
