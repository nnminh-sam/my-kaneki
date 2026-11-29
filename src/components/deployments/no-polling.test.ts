import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";

describe("Deployment status on-demand fetching (no background polling)", () => {
  it("sidebar.tsx does not poll /api/vercel/deployments with setInterval or useEffect", async () => {
    const source = await readFile(
      path.resolve("src/components/sidebar.tsx"),
      "utf8",
    );

    assert.equal(source.includes("setInterval"), false);
    assert.equal(source.includes("useEffect"), false);
    assert.ok(source.includes("/api/vercel/deployments?limit=25"));
    assert.ok(source.includes('aria-label="Check deployment status"'));
  });

  it("DeploymentsView.tsx does not auto-poll with setInterval or autoRefresh", async () => {
    const source = await readFile(
      path.resolve("src/components/deployments/DeploymentsView.tsx"),
      "utf8",
    );

    assert.equal(source.includes("setInterval"), false);
    assert.equal(source.includes("autoRefresh"), false);
    assert.ok(source.includes("refreshDeployments"));
  });
});
