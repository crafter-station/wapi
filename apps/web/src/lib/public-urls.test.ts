import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { getApiPublicUrl, getWebPublicUrl } from "./public-urls";

const KEYS = ["API_PUBLIC_URL", "PUBLIC_URL", "NEXT_PUBLIC_API_URL", "WEB_PUBLIC_URL"] as const;

const saved = new Map<string, string | undefined>();
const warn = console.warn;

beforeEach(() => {
  for (const key of KEYS) {
    saved.set(key, process.env[key]);
    delete process.env[key];
  }
  console.warn = () => {};
});

afterEach(() => {
  for (const key of KEYS) {
    const value = saved.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  console.warn = warn;
});

describe("getApiPublicUrl", () => {
  test("falls back to the hosted API when nothing is configured", () => {
    expect(getApiPublicUrl()).toBe("https://api.wapi.crafter.run");
  });

  test("reads the environment per call, not at import time", () => {
    process.env["API_PUBLIC_URL"] = "https://api.example.test";
    expect(getApiPublicUrl()).toBe("https://api.example.test");
    process.env["API_PUBLIC_URL"] = "https://api.example.test:8443";
    expect(getApiPublicUrl()).toBe("https://api.example.test:8443");
  });

  test("keeps plain HTTP for self-hosted installs and strips trailing slashes", () => {
    process.env["API_PUBLIC_URL"] = "http://192.168.1.10:3001//";
    expect(getApiPublicUrl()).toBe("http://192.168.1.10:3001");
  });

  test("keeps a path prefix", () => {
    process.env["API_PUBLIC_URL"] = "https://host.test/wapi/";
    expect(getApiPublicUrl()).toBe("https://host.test/wapi");
  });

  test("accepts the legacy PUBLIC_URL and NEXT_PUBLIC_API_URL names", () => {
    process.env["PUBLIC_URL"] = "http://edge.test:8080";
    expect(getApiPublicUrl()).toBe("http://edge.test:8080");

    delete process.env["PUBLIC_URL"];
    process.env["NEXT_PUBLIC_API_URL"] = "http://legacy.test";
    expect(getApiPublicUrl()).toBe("http://legacy.test");
  });

  test("rejects non-http protocols instead of rendering them into hrefs", () => {
    for (const value of ["javascript:alert(1)", "file:///etc/passwd", "data:text/html,x", "ftp://host.test"]) {
      process.env["API_PUBLIC_URL"] = value;
      expect(getApiPublicUrl()).toBe("https://api.wapi.crafter.run");
    }
  });

  test("rejects embedded credentials", () => {
    process.env["API_PUBLIC_URL"] = "https://user:pass@host.test";
    expect(getApiPublicUrl()).toBe("https://api.wapi.crafter.run");
  });

  test("rejects unparsable values and empty strings", () => {
    for (const value of ["not a url", "://host", "   "]) {
      process.env["API_PUBLIC_URL"] = value;
      expect(getApiPublicUrl()).toBe("https://api.wapi.crafter.run");
    }
  });
});

describe("getWebPublicUrl", () => {
  test("falls back to the hosted site", () => {
    expect(getWebPublicUrl()).toBe("https://wapi.crafter.run");
  });

  test("validates the configured value", () => {
    process.env["WEB_PUBLIC_URL"] = "http://wapi.internal:3000/";
    expect(getWebPublicUrl()).toBe("http://wapi.internal:3000");

    process.env["WEB_PUBLIC_URL"] = "javascript:alert(1)";
    expect(getWebPublicUrl()).toBe("https://wapi.crafter.run");
  });
});
