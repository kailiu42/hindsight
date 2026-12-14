import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const { realpathSync } = vi.hoisted(() => ({ realpathSync: vi.fn() }));
vi.mock("node:fs", async () => ({
  ...(await vi.importActual<typeof import("node:fs")>("node:fs")),
  realpathSync,
}));

const { readProjectIdFile, readProjectIdFromRoots } = await import("./project-id");
const { deriveBankId } = await import("./bank");

function errno(code: string): Error {
  return Object.assign(new Error(code), { code });
}

describe("project-id transient filesystem failures", () => {
  afterEach(() => vi.clearAllMocks());

  it("reports failure — never absence — when every attempt hits a transient OS error", () => {
    realpathSync.mockImplementation(() => {
      throw errno("EMFILE");
    });

    expect(readProjectIdFile("/trusted/myrepo")).toEqual({
      status: "failed",
      reason: "EMFILE",
    });
    expect(realpathSync).toHaveBeenCalledTimes(3);
  });

  it("treats ENOENT as absence without retrying", () => {
    realpathSync
      .mockImplementationOnce((p: string) => p)
      .mockImplementationOnce(() => {
        throw errno("ENOENT");
      });

    expect(readProjectIdFile("/trusted/myrepo")).toEqual({ status: "absent" });
    expect(realpathSync).toHaveBeenCalledTimes(2);
  });

  it("stops immediately when a higher-priority root fails transiently instead of reading a fallback root", () => {
    realpathSync.mockImplementation((p: string) => {
      if (p.startsWith("/trusted/wt")) throw errno("EIO");
      return p;
    });

    expect(readProjectIdFromRoots(["/trusted/wt", "/trusted/main"])).toEqual({
      status: "failed",
      reason: "EIO",
    });
    // Never probed `/trusted/main` once `/trusted/wt` exhausted retries.
    expect(realpathSync.mock.calls.every(([arg]) => String(arg).startsWith("/trusted/wt"))).toBe(
      true
    );
  });

  it("throws BankResolutionError with project-id context when trust realpath hits a persistent transient error", () => {
    realpathSync.mockImplementation(() => {
      throw errno("EMFILE");
    });

    expect(() =>
      deriveBankId(
        {
          bankIdTemplate: "project-{projectId}",
          projectIdFile: true,
          optInPaths: ["/trusted"],
        },
        "/trusted/plain-dir"
      )
    ).toThrow(/project-id read failed.*EMFILE/);
  });

  it("treats a degraded unrelated optInPaths prefix as unmatched instead of failing unrelated repos", () => {
    realpathSync.mockImplementation((p: string) => {
      if (p.startsWith("/mnt/stale-nfs")) throw errno("EIO");
      return p;
    });

    expect(
      deriveBankId(
        {
          bankIdTemplate: "project-{projectId}",
          projectIdFile: true,
          optInPaths: ["/mnt/stale-nfs", "/trusted"],
        },
        "/local/plain-dir"
      )
    ).toBe("project-plain-dir");
  });

  it("resolveHostMemory does not read .agents/project-id or throw when a per-bank override disables the workspace", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hs-retry-host-"));
    const cfgPath = join(dir, "coding-agent.json");
    const prevCfg = process.env.HINDSIGHT_CONFIG;
    try {
      writeFileSync(
        cfgPath,
        JSON.stringify({
          apiUrl: "http://server",
          bankId: "shared-memory",
          projectIdFile: true,
          optInPaths: [dir],
          recallTags: ["project:{projectId}"],
          banks: { "shared-memory": { disabled: true } },
        })
      );
      realpathSync.mockImplementation(() => {
        throw errno("EMFILE");
      });
      vi.resetModules();
      process.env.HINDSIGHT_CONFIG = cfgPath;
      const { resolveHostMemory } = await import("./host-client");
      const { cfg } = resolveHostMemory("dsh", dir);
      expect(cfg.disabled).toBe(true);
      expect(realpathSync).not.toHaveBeenCalled();
    } finally {
      if (prevCfg === undefined) delete process.env.HINDSIGHT_CONFIG;
      else process.env.HINDSIGHT_CONFIG = prevCfg;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
