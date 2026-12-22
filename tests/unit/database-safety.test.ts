import { describe, expect, it } from "vitest";
import { withVerifiedTls } from "../../packages/db/connection-string.js";
import { assertDisposableDatabase, validateTestUrl } from "../helpers/env.js";

describe("database transport", () => {
  it("requires remote TLS even when no mode is supplied", () => {
    expect(new URL(withVerifiedTls("postgres://u:p@remote.example/db", {})).searchParams.get("sslmode")).toBe("verify-full");
  });
  it.each(["sslmode=disable", "sslmode=require&sslmode=disable", "ssl=false", "host=127.0.0.1"])("refuses unsafe remote option %s", (query) => {
    expect(() => withVerifiedTls("postgres://u:p@remote.example/db?" + query, {})).toThrow();
  });
  it("allows plaintext only on explicit nonproduction loopback", () => {
    const url = "postgres://u:p@127.0.0.1:55432/db?sslmode=disable";
    expect(() => withVerifiedTls(url, {})).toThrow();
    expect(() => withVerifiedTls(url, { ALLOW_INSECURE_LOCAL_DB: "true", NODE_ENV: "production" })).toThrow();
    expect(withVerifiedTls(url, { ALLOW_INSECURE_LOCAL_DB: "true" })).toBe(url);
  });
});
describe("test database safety", () => {
  const valid = "postgres://snapwork_test_owner:p@127.0.0.1:55432/snapwork_test?sslmode=disable";
  it("allows only the dedicated local database", () => {
    expect(validateTestUrl(valid, "snapwork_test_owner")).toBe(valid);
  });
  it.each(["remote.example", "localhost"])("refuses host %s", (host) => {
    expect(() => validateTestUrl(valid.replace("127.0.0.1", host), "snapwork_test_owner")).toThrow();
  });
  it.each(["/production", "/snapwork_demo"])("refuses database %s", (path) => {
    expect(() => validateTestUrl(valid.replace("/snapwork_test?", path + "?"), "snapwork_test_owner")).toThrow();
  });
  it("rejects query overrides and owner mismatches", () => {
    expect(() => validateTestUrl(valid + "&host=remote.example", "snapwork_test_owner")).toThrow();
    expect(() => validateTestUrl(valid, "orders_app")).toThrow();
  });
  it("requires the live disposable database marker", async () => {
    const db = { query: async () => ({ rows: [{ db: "snapwork_test", username: "snapwork_test_owner", marker: "production" }] }) };
    await expect(assertDisposableDatabase(db)).rejects.toThrow();
  });
});
