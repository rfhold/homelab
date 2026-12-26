import assert = require("node:assert/strict");
import { afterEach, test } from "node:test";
import { TechnitiumAddressRecordProvider } from "./address-record";

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

const record = {
  serverUrl: "http://dns.test", adminPassword: "test", zoneName: "example.test",
  domain: "laptop.example.test", address: "10.0.0.13", ttl: 300,
};

function serve(records: object[]): URL[] {
  const calls: URL[] = [];
  globalThis.fetch = (async (input: string) => {
    const url = new URL(input);
    if (url.pathname === "/api/user/login") return Response.json({ status: "ok", token: "t" });
    calls.push(url);
    return Response.json({ status: "ok", response: { records } });
  }) as unknown as typeof fetch;
  return calls;
}

test("create replaces the addresses already on the name", async () => {
  const calls = serve([]);
  const result = await new TechnitiumAddressRecordProvider().create(record);
  assert.equal(result.id, record.domain);
  assert.deepEqual(calls.map(call => call.pathname), ["/api/zones/records/add"]);
  assert.deepEqual(Object.fromEntries(calls[0].searchParams), {
    token: "t", zone: "example.test", domain: "laptop.example.test", type: "A", ipAddress: "10.0.0.13", ttl: "300", overwrite: "true",
  });
});

test("delete leaves an address that someone else set", async () => {
  const calls = serve([{ name: record.domain, type: "A", ttl: 60, disabled: false, rData: { ipAddress: "10.0.0.99" } }]);
  await new TechnitiumAddressRecordProvider().delete(record.domain, record);
  assert.deepEqual(calls.map(call => call.pathname), ["/api/zones/records/get"]);
});

test("read reports drift and a missing record", async () => {
  const provider = new TechnitiumAddressRecordProvider();
  serve([{ name: record.domain, type: "A", ttl: 60, disabled: false, rData: { ipAddress: "10.0.0.99" } }]);
  assert.deepEqual((await provider.read(record.domain, record)).props, { ...record, address: "10.0.0.99", ttl: 60 });
  serve([{ name: record.domain, type: "TXT", ttl: 60, disabled: false, rData: { text: "x" } }]);
  assert.equal((await provider.read(record.domain, record)).id, undefined);
});
