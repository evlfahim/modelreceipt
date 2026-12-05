import { describe, expect, it } from "vitest";
import { PACKAGE_NAME, SCHEMA_VERSION, coreIdentity } from "../src/core/index.js";

describe("scaffold placeholder", () => {
  it("exposes the core package identity", () => {
    expect(PACKAGE_NAME).toBe("modelreceipt-core");
    expect(SCHEMA_VERSION).toBe(1);
    expect(coreIdentity()).toBe("modelreceipt-core@schema-v1");
  });
});