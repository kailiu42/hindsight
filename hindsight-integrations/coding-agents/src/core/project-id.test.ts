import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bankDisplayName, bankProjectName, deriveBankId, isOptedIn } from "./bank";
import { applyBankConfig, readEnvConfig, resolveConfig } from "./config";
import { HindsightClient } from "./hindsight";
import { log } from "./log";
import { parseProjectIdContent, readProjectIdFile, readProjectIdFromRoots } from "./project-id";
import { buildRetainStamp, resolveRecallTags } from "./retain-stamp";

const UUID_V7 = "019b1c2d-7e4a-7f10-8b2c-9d3e4f5a6b7c";
const UUID_V4 = "550e8400-e29b-41d4-a716-446655440000";

function writeProjectId(dir: string, content: string | Buffer): string {
  const agentsDir = join(dir, ".agents");
  mkdirSync(agentsDir, { recursive: true });
  const file = join(agentsDir, "project-id");
  if (typeof content === "string") writeFileSync(file, content, "utf8");
  else writeFileSync(file, content);
  return file;
}

/** Create a file or directory symlink cross-platform; returns false if Windows denies privilege. */
function trySymlink(target: string, linkPath: string, isDir: boolean): boolean {
  try {
    symlinkSync(target, linkPath, isDir && process.platform === "win32" ? "junction" : undefined);
    return true;
  } catch (error) {
    if (process.platform === "win32" && (error as NodeJS.ErrnoException)?.code === "EPERM") {
      return false;
    }
    throw error;
  }
}

function initRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main", dir]);
  execFileSync("git", ["-C", dir, "config", "user.name", "Test"]);
  execFileSync("git", ["-C", dir, "config", "user.email", "test@example.invalid"]);
  execFileSync("git", ["-C", dir, "commit", "--allow-empty", "-qm", "seed"]);
}

describe("parseProjectIdContent", () => {
  it("parses UUIDv7 and UUIDv4 values", () => {
    expect(parseProjectIdContent(`${UUID_V7}\n`)).toBe(UUID_V7);
    expect(parseProjectIdContent(`${UUID_V4}\n`)).toBe(UUID_V4);
  });

  it("ignores blank lines and # comments, trims whitespace, and lowercases", () => {
    const content = [
      "",
      "   # Project: infra/deployment",
      "# another comment",
      `  ${UUID_V7.toUpperCase()}  `,
      UUID_V4,
    ].join("\r\n");
    expect(parseProjectIdContent(content)).toBe(UUID_V7);
  });

  it("handles a leading UTF-8 BOM gracefully", () => {
    expect(parseProjectIdContent(`\uFEFF# comment\n${UUID_V7}\n`)).toBe(UUID_V7);
    expect(parseProjectIdContent(`\uFEFF${UUID_V7}\n`)).toBe(UUID_V7);
  });

  it("rejects empty, comment-only, and malformed values (fail-closed)", () => {
    for (const bad of [
      "",
      "   \n\n# only comments\n",
      "not-a-uuid",
      UUID_V7.replace(/-/g, ""), // missing hyphens
      `${UUID_V7} # inline comment not allowed`,
      `${UUID_V7}a`, // too long
      UUID_V7.slice(0, -1), // too short
      "019b1c2d-7e4a-7f10-8b2c-9d3e4f5a6b7g", // non-hex character
      "../../etc/passwd",
      "project/foo?x=1",
    ]) {
      expect(parseProjectIdContent(bad), `input: ${JSON.stringify(bad)}`).toBeNull();
    }
  });
});

describe("readProjectIdFile / readProjectIdFromRoots", () => {
  let root: string;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "hs-pid-file-")));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  it("returns absent silently when .agents/project-id is absent", () => {
    const warn = vi.spyOn(log, "warn").mockImplementation(() => {});
    expect(readProjectIdFile(root)).toEqual({ status: "absent" });
    expect(warn).not.toHaveBeenCalled();
  });

  it("reads a valid file without warnings", () => {
    const warn = vi.spyOn(log, "warn").mockImplementation(() => {});
    writeProjectId(root, `# repo\n${UUID_V7.toUpperCase()}\n`);
    expect(readProjectIdFile(root)).toEqual({ status: "found", id: UUID_V7 });
    expect(warn).not.toHaveBeenCalled();
  });

  it("rejects malformed UTF-8 byte sequences with a warning", () => {
    const warn = vi.spyOn(log, "warn").mockImplementation(() => {});
    writeProjectId(
      root,
      Buffer.concat([
        Buffer.from("# bad "),
        Buffer.from([0xff, 0xfe]),
        Buffer.from(`\n${UUID_V7}\n`),
      ])
    );
    expect(readProjectIdFile(root)).toEqual({ status: "absent" });
    expect(warn).toHaveBeenCalledOnce();
  });

  it("logs a warning and ignores invalid content", () => {
    const warn = vi.spyOn(log, "warn").mockImplementation(() => {});
    writeProjectId(root, "evil/../bank\n");
    expect(readProjectIdFile(root)).toEqual({ status: "absent" });
    expect(warn).toHaveBeenCalledOnce();
  });

  it("logs a warning and ignores a directory at .agents/project-id", () => {
    const warn = vi.spyOn(log, "warn").mockImplementation(() => {});
    mkdirSync(join(root, ".agents", "project-id"), { recursive: true });
    expect(readProjectIdFile(root)).toEqual({ status: "absent" });
    expect(warn).toHaveBeenCalledOnce();
  });

  it("logs a warning and ignores an oversized .agents/project-id file", () => {
    const warn = vi.spyOn(log, "warn").mockImplementation(() => {});
    writeProjectId(root, `${"#".repeat(5000)}\n${UUID_V7}\n`);
    expect(readProjectIdFile(root)).toEqual({ status: "absent" });
    expect(warn).toHaveBeenCalledOnce();
  });

  it("rejects a symlinked .agents/project-id escaping the project root", () => {
    const warn = vi.spyOn(log, "warn").mockImplementation(() => {});
    const outside = join(root, "outside");
    const repoDir = join(root, "repo");
    mkdirSync(outside, { recursive: true });
    mkdirSync(join(repoDir, ".agents"), { recursive: true });
    const target = join(outside, "id.txt");
    writeFileSync(target, `${UUID_V7}\n`, "utf8");
    if (!trySymlink(target, join(repoDir, ".agents", "project-id"), false)) return;

    expect(readProjectIdFile(repoDir)).toEqual({ status: "absent" });
    expect(warn).toHaveBeenCalledOnce();
  });

  it("falls through from an invalid first root to a valid second root and deduplicates roots", () => {
    const warn = vi.spyOn(log, "warn").mockImplementation(() => {});
    const wt = join(root, "wt");
    const main = join(root, "main");
    mkdirSync(wt, { recursive: true });
    mkdirSync(main, { recursive: true });
    writeProjectId(wt, "broken-uuid\n");
    writeProjectId(main, `${UUID_V7}\n`);

    expect(readProjectIdFromRoots([wt, wt, main])).toEqual({
      status: "found",
      id: UUID_V7,
    });
    // Deduplicated `wt` only logs once.
    expect(warn).toHaveBeenCalledOnce();
  });
});

describe(".agents/project-id integration with bank resolution, worktrees, and trust boundary", () => {
  let root: string;
  let trustedDir: string;
  let untrustedDir: string;
  let repo: string;
  let externalWorktree: string;
  let plainDir: string;
  let savedClaudeProjectDir: string | undefined;

  beforeEach(() => {
    savedClaudeProjectDir = process.env.CLAUDE_PROJECT_DIR;
    delete process.env.CLAUDE_PROJECT_DIR;

    root = realpathSync(mkdtempSync(join(tmpdir(), "hs-pid-bank-")));
    trustedDir = join(root, "trusted");
    untrustedDir = join(root, "untrusted");
    repo = join(trustedDir, "chat");
    externalWorktree = join(root, "worktrees", "chat-feat");
    plainDir = join(trustedDir, "notes");

    initRepo(repo);
    mkdirSync(join(root, "worktrees"), { recursive: true });
    execFileSync("git", ["-C", repo, "worktree", "add", "-q", "-b", "feat", externalWorktree]);
    mkdirSync(plainDir, { recursive: true });
    initRepo(join(untrustedDir, "oss-repo"));
  });

  afterEach(() => {
    if (savedClaudeProjectDir === undefined) delete process.env.CLAUDE_PROJECT_DIR;
    else process.env.CLAUDE_PROJECT_DIR = savedClaudeProjectDir;
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  it("defaults projectIdFile to false and ignores non-boolean JSON values", () => {
    writeProjectId(repo, `${UUID_V7}\n`);
    const cfg = resolveConfig({
      bankIdTemplate: "project-{projectId}",
      optInOnly: true,
      optInPaths: [trustedDir],
    });
    expect(cfg.projectIdFile).toBe(false);
    expect(deriveBankId(cfg, repo)).toBe("project-chat");
    expect(bankDisplayName(cfg, repo)).toBeUndefined();

    // Hand-edited JSON strings or numbers must not silently enable the opt-in flag.
    for (const invalid of ["false", "true", 1, {}]) {
      const badCfg = resolveConfig({
        projectIdFile: invalid as never,
        bankIdTemplate: "project-{projectId}",
        optInPaths: [trustedDir],
      });
      expect(badCfg.projectIdFile).toBe(false);
      expect(deriveBankId(badCfg, repo)).toBe("project-chat");
    }
  });

  it("resolves project-<uuid> when enabled & trusted, and project-<repo> when file is absent (OMP parity)", () => {
    const cfg = resolveConfig({
      projectIdFile: true,
      bankIdTemplate: "project-{projectId}",
      optInOnly: true,
      optInPaths: [trustedDir],
    });

    // Absent: falls back to `{gitProject}` -> `project-chat`
    expect(deriveBankId(cfg, repo)).toBe("project-chat");
    expect(bankProjectName(cfg, repo)).toBe("chat");
    expect(bankDisplayName(cfg, repo)).toBeUndefined();

    // Present: resolves `project-<uuid>` while `bankProjectName` and `bankDisplayName` stay readable
    writeProjectId(repo, `# Project: chat\n${UUID_V7}\n`);
    expect(deriveBankId(cfg, repo)).toBe(`project-${UUID_V7}`);
    expect(bankProjectName(cfg, repo)).toBe("chat");
    expect(bankDisplayName(cfg, repo)).toBe("chat");
  });

  it("checks current worktree first, then falls back to main worktree when missing or invalid", () => {
    const warn = vi.spyOn(log, "warn").mockImplementation(() => {});
    const cfg = resolveConfig({
      projectIdFile: true,
      bankIdTemplate: "project-{projectId}",
      optInOnly: true,
      optInPaths: [trustedDir],
    });

    writeProjectId(repo, `${UUID_V7}\n`);

    // Linked worktree outside `trustedDir` inherits trust from main checkout (`trustedDir/chat`),
    // and falls back to main worktree's `.agents/project-id` when absent in the worktree.
    expect(isOptedIn(cfg, externalWorktree)).toBe(true);
    expect(deriveBankId(cfg, externalWorktree)).toBe(`project-${UUID_V7}`);

    // Nested subdirectory inside the linked worktree resolves identically.
    const nested = join(externalWorktree, "src", "deep");
    mkdirSync(nested, { recursive: true });
    expect(deriveBankId(cfg, nested)).toBe(`project-${UUID_V7}`);

    // Current worktree's own valid `.agents/project-id` takes priority over main worktree.
    writeProjectId(externalWorktree, `${UUID_V4}\n`);
    expect(deriveBankId(cfg, externalWorktree)).toBe(`project-${UUID_V4}`);
    expect(deriveBankId(cfg, nested)).toBe(`project-${UUID_V4}`);

    // Invalid file in current worktree logs a warning and falls back to main worktree's valid UUID.
    writeProjectId(externalWorktree, "not-a-valid-uuid\n");
    expect(deriveBankId(cfg, externalWorktree)).toBe(`project-${UUID_V7}`);
    expect(warn).toHaveBeenCalledOnce();

    // Both worktree and main invalid -> logs warnings and falls back cleanly to `{gitProject}`.
    writeProjectId(repo, "also-invalid\n");
    expect(deriveBankId(cfg, externalWorktree)).toBe("project-chat");
    expect(warn).toHaveBeenCalledTimes(3);
  });

  it("honours resolveWorktrees: false with stable worktree scope/displayName across subdirectories", () => {
    writeProjectId(repo, `${UUID_V7}\n`);
    const cfg = resolveConfig({
      projectIdFile: true,
      resolveWorktrees: false,
      bankIdTemplate: "project-{projectId}",
      optInPaths: [root],
      retainTags: ["project:{projectId}", "git:{gitProject}"],
    });

    // Main worktree has the file, externalWorktree does not -> bank falls back to worktree basename,
    // while retain stamp `{projectId}` stays aligned with worktree-aware `{gitProject}`.
    expect(deriveBankId(cfg, externalWorktree)).toBe("project-chat-feat");
    const stampWithoutFile = buildRetainStamp(cfg, {
      directory: externalWorktree,
      harness: "codex",
      bankId: "shared",
      stampBranch: false,
    });
    expect(stampWithoutFile.tags).toEqual(["project:chat", "git:chat"]);

    // Once externalWorktree has its own `.agents/project-id`, sessions started in different
    // subdirectories share one UUID bank AND one stable worktree name for page scope & displayName.
    writeProjectId(externalWorktree, `${UUID_V4}\n`);
    const subA = join(externalWorktree, "src");
    const subB = join(externalWorktree, "lib");
    mkdirSync(subA, { recursive: true });
    mkdirSync(subB, { recursive: true });
    expect(deriveBankId(cfg, subA, "codex", subA)).toBe(`project-${UUID_V4}`);
    expect(deriveBankId(cfg, subB, "codex", subB)).toBe(`project-${UUID_V4}`);
    expect(bankProjectName(cfg, subA, subA)).toBe("chat-feat");
    expect(bankProjectName(cfg, subB, subB)).toBe("chat-feat");
    expect(bankDisplayName(cfg, subA, subA)).toBe("chat-feat");
    expect(bankDisplayName(cfg, subB, subB)).toBe("chat-feat");

    // Moving `cwd` outside the worktree (e.g. `cd` to a non-git dir) stays anchored on `sessionRoot`.
    expect(deriveBankId(cfg, plainDir, "codex", subA)).toBe(`project-${UUID_V4}`);

    // Moving `cwd` into a DIFFERENT trusted git repo resolves to THAT repo's UUID bank rather than
    // routing repo B's history into repo A's bank (matches `resolveWorktrees: true`).
    expect(deriveBankId(cfg, repo, "codex", subA)).toBe(`project-${UUID_V7}`);
  });

  it("supports non-git trusted directories and preserves sessionRoot when cwd moves", () => {
    writeProjectId(plainDir, `${UUID_V7}\n`);
    const sub = join(plainDir, "chapter-1");
    mkdirSync(sub, { recursive: true });

    const cfg = resolveConfig({
      projectIdFile: true,
      bankIdTemplate: "project-{projectId}",
      optInOnly: true,
      optInPaths: [trustedDir],
    });

    expect(deriveBankId(cfg, plainDir)).toBe(`project-${UUID_V7}`);
    expect(deriveBankId(cfg, sub, "codex", plainDir)).toBe(`project-${UUID_V7}`);
    expect(bankProjectName(cfg, sub, plainDir)).toBe("notes");
    expect(bankDisplayName(cfg, sub, plainDir)).toBe("notes");
  });

  it("binds trust to each actual candidate root — blocks sessionRoot bypass, subdirectory whitelist, and symlink escape", () => {
    const evilDir = join(untrustedDir, "evil-plain");
    mkdirSync(evilDir, { recursive: true });
    writeProjectId(evilDir, `${UUID_V7}\n`);

    const cfg = resolveConfig({
      projectIdFile: true,
      optInOnly: false,
      optInPaths: [trustedDir],
      bankIdTemplate: "project-{projectId}",
    });

    // Session started in untrusted `/untrusted/evil-plain` then `cd`d into trusted `/trusted/notes`:
    // nonGitRoot is `evilDir` (not trusted), so its forged `.agents/project-id` MUST be ignored.
    expect(deriveBankId(cfg, plainDir, "codex", evilDir)).toBe("project-evil-plain");
    expect(bankDisplayName(cfg, plainDir, evilDir)).toBeUndefined();

    // Whitelisting only a subdirectory of a repo must NOT trust the repo root's `.agents/project-id`.
    const repoSub = join(repo, "packages", "sub");
    mkdirSync(repoSub, { recursive: true });
    writeProjectId(repo, `${UUID_V7}\n`);
    const subOnlyCfg = resolveConfig({
      projectIdFile: true,
      optInOnly: false,
      optInPaths: [repoSub],
      bankIdTemplate: "project-{projectId}",
    });
    expect(deriveBankId(subOnlyCfg, repoSub)).toBe("project-chat");

    // Symlink placed inside `trustedDir` pointing to an untrusted repo must NOT trust the target.
    const untrustedRepo = join(untrustedDir, "oss-repo");
    writeProjectId(untrustedRepo, `${UUID_V4}\n`);
    const symlinkInsideTrusted = join(trustedDir, "linked-oss");
    if (trySymlink(untrustedRepo, symlinkInsideTrusted, true)) {
      expect(deriveBankId(cfg, symlinkInsideTrusted)).toBe("project-oss-repo");
    }
  });

  it("enforces fail-closed trust whitelist even when optInOnly is false and warns on empty optInPaths", () => {
    const warn = vi.spyOn(log, "warn").mockImplementation(() => {});
    const untrustedRepo = join(untrustedDir, "oss-repo");
    writeProjectId(repo, `${UUID_V7}\n`);
    writeProjectId(untrustedRepo, `${UUID_V4}\n`);

    // With optInOnly: false + optInPaths: [trustedDir], trusted repo uses UUID, untrusted ignores it.
    const scopedCfg = resolveConfig({
      projectIdFile: true,
      optInOnly: false,
      optInPaths: [trustedDir],
      bankIdTemplate: "project-{projectId}",
    });
    expect(deriveBankId(scopedCfg, repo)).toBe(`project-${UUID_V7}`);
    expect(deriveBankId(scopedCfg, untrustedRepo)).toBe("project-oss-repo");
    expect(bankDisplayName(scopedCfg, untrustedRepo)).toBeUndefined();
    expect(warn).not.toHaveBeenCalled();

    // With optInOnly: false + empty optInPaths, fail-closed everywhere with a warning — even if
    // `mapPathToBank` names a different directory.
    const emptyWhitelistCfg = resolveConfig({
      projectIdFile: true,
      optInOnly: false,
      optInPaths: [],
      mapPathToBank: { [plainDir]: "notes-shared" },
      bankIdTemplate: "project-{projectId}",
    });
    expect(deriveBankId(emptyWhitelistCfg, repo)).toBe("project-chat");
    expect(warn).toHaveBeenCalledOnce();
    // `bankDisplayName` stays quiet so one session start doesn't duplicate the empty-whitelist warning.
    expect(bankDisplayName(emptyWhitelistCfg, repo)).toBeUndefined();
    expect(warn).toHaveBeenCalledOnce();
  });

  it("preserves resolution priority: mapPathToBank > static bankId > {projectId} > {gitProject}", () => {
    writeProjectId(repo, `${UUID_V7}\n`);

    const mappedCfg = resolveConfig({
      projectIdFile: true,
      bankId: "static-bank",
      bankIdTemplate: "project-{projectId}",
      mapPathToBank: { [repo]: "mapped-bank" },
      optInPaths: [trustedDir],
    });
    expect(deriveBankId(mappedCfg, repo)).toBe("mapped-bank");
    expect(bankDisplayName(mappedCfg, repo)).toBeUndefined();

    const staticCfg = resolveConfig({
      projectIdFile: true,
      bankId: "static-bank",
      bankIdTemplate: "project-{projectId}",
      optInPaths: [trustedDir],
    });
    expect(deriveBankId(staticCfg, repo)).toBe("static-bank");
    expect(bankDisplayName(staticCfg, repo)).toBeUndefined();

    const disabledDynamicCfg = resolveConfig({
      projectIdFile: true,
      dynamicBankId: false,
      bankIdTemplate: "project-{projectId}",
      optInPaths: [trustedDir],
    });
    expect(deriveBankId(disabledDynamicCfg, repo)).toBe("coding");
    expect(bankDisplayName(disabledDynamicCfg, repo)).toBeUndefined();
  });

  it("expands {projectId} in retainTags, retainMetadata, retainContext, and recallTags (including mapPathToBank trust)", () => {
    const warn = vi.spyOn(log, "warn").mockImplementation(() => {});
    writeProjectId(repo, `${UUID_V7}\n`);

    const cfg = resolveConfig({
      projectIdFile: true,
      optInPaths: [],
      mapPathToBank: { [repo]: "shared" },
      retainTags: ["project:{projectId}", "repo:{gitProject}"],
      retainMetadata: { project_id: "{projectId}" },
      retainContext: "session for {projectId}",
      recallTags: ["project:{projectId}"],
    });

    // Mapped repo is trusted for retain/recall tags with no warning.
    const stamp = buildRetainStamp(cfg, {
      directory: repo,
      harness: "codex",
      bankId: "shared",
      stampBranch: false,
    });
    expect(stamp.tags).toEqual([`project:${UUID_V7}`, "repo:chat"]);
    expect(stamp.metadata).toEqual({ project_id: UUID_V7 });
    expect(stamp.context).toBe(`session for ${UUID_V7}`);
    expect(
      resolveRecallTags(
        cfg.recallTags,
        { directory: repo, harness: "codex", bankId: "shared" },
        cfg
      )
    ).toEqual([`project:${UUID_V7}`]);
    expect(warn).not.toHaveBeenCalled();

    // Unmapped repo when `optInPaths` is empty logs a warning and falls back to `{gitProject}`.
    const untrustedRepo = join(untrustedDir, "oss-repo");
    writeProjectId(untrustedRepo, `${UUID_V4}\n`);
    const untrustedStamp = buildRetainStamp(cfg, {
      directory: untrustedRepo,
      harness: "codex",
      bankId: "shared",
      stampBranch: false,
    });
    expect(untrustedStamp.tags).toEqual(["project:oss-repo", "repo:oss-repo"]);
    expect(
      resolveRecallTags(
        cfg.recallTags,
        { directory: untrustedRepo, harness: "codex", bankId: "shared" },
        cfg
      )
    ).toEqual(["project:oss-repo"]);
    expect(warn).toHaveBeenCalled();
  });

  it("supports HINDSIGHT_PROJECT_ID_FILE env var and excludes projectIdFile from per-bank/path overrides", () => {
    expect(readEnvConfig({ HINDSIGHT_PROJECT_ID_FILE: "true" }).projectIdFile).toBe(true);
    expect(readEnvConfig({ HINDSIGHT_PROJECT_ID_FILE: "false" }).projectIdFile).toBe(false);

    const base = resolveConfig({
      projectIdFile: false,
      banks: { "coding-agent::chat": { projectIdFile: true } },
      paths: { [trustedDir]: { projectIdFile: true } },
    });
    const applied = applyBankConfig(base, "coding-agent::chat", repo);
    expect(applied.cfg.projectIdFile).toBe(false);
  });
});

describe("HindsightClient UUID bank display name (GET /banks + PUT { name })", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("sets PUT { name } when the bank still has the default name (name === bank_id), even if lazily created by a cold-start retain", async () => {
    const bankId = `project-${UUID_V7}`;
    const calls: { method: string; url: string; body?: unknown }[] = [];
    const logs: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        const method = init?.method ?? "GET";
        const u = String(url);
        calls.push({
          method,
          url: u,
          body: init?.body ? JSON.parse(String(init.body)) : undefined,
        });
        if (method === "GET" && u.endsWith("/config")) {
          // Simulate survey-baseline retain having already lazily created the bank.
          return Response.json({ config: {}, overrides: {} });
        }
        if (method === "GET" && u.includes("/v1/default/banks?q=")) {
          return Response.json({ banks: [{ bank_id: bankId, name: bankId }] });
        }
        return Response.json({ ok: true });
      })
    );

    const client = new HindsightClient({
      apiUrl: "http://hs.test",
      bank: bankId,
      project: "chat",
      displayName: "chat",
      log: (m) => logs.push(m),
    });
    await client.configureBankSettings();

    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      `GET http://hs.test/v1/default/banks/${bankId}/config`,
      `POST http://hs.test/v1/default/banks/${bankId}/import`,
      `GET http://hs.test/v1/default/banks?q=${encodeURIComponent(bankId)}&limit=100`,
      `PUT http://hs.test/v1/default/banks/${bankId}`,
    ]);
    expect(calls[3].body).toEqual({ name: "chat" });
    expect(logs.some((m) => m.includes("set display name"))).toBe(true);
  });

  it("sets PUT { name } when server reports an empty or null name", async () => {
    const bankId = `project-${UUID_V7}`;
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        const method = init?.method ?? "GET";
        const u = String(url);
        calls.push(`${method} ${u}`);
        if (method === "GET" && u.endsWith("/config")) {
          return Response.json({ config: {}, overrides: {} });
        }
        if (method === "GET" && u.includes("/v1/default/banks?q=")) {
          return Response.json({ banks: [{ bank_id: bankId, name: null }] });
        }
        return Response.json({ ok: true });
      })
    );

    const client = new HindsightClient({
      apiUrl: "http://hs.test",
      bank: bankId,
      displayName: "chat",
    });
    await client.configureBankSettings();

    expect(calls.some((c) => c === `PUT http://hs.test/v1/default/banks/${bankId}`)).toBe(true);
  });

  it("never overwrites a customized bank.name", async () => {
    const bankId = `project-${UUID_V7}`;
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        const method = init?.method ?? "GET";
        const u = String(url);
        calls.push(`${method} ${u}`);
        if (method === "GET" && u.endsWith("/config")) {
          return Response.json({ config: {}, overrides: {} });
        }
        if (method === "GET" && u.includes("/v1/default/banks?q=")) {
          return Response.json({ banks: [{ bank_id: bankId, name: "User Renamed Bank" }] });
        }
        return Response.json({ ok: true });
      })
    );

    const client = new HindsightClient({
      apiUrl: "http://hs.test",
      bank: bankId,
      displayName: "chat",
    });
    await client.configureBankSettings();

    expect(calls.some((c) => c.startsWith("PUT "))).toBe(false);
  });

  it("never writes PUT when GET /banks fails, returns non-OK, or omits the exact bank_id", async () => {
    const bankId = `project-${UUID_V7}`;
    for (const responder of [
      () => {
        throw new Error("connection reset");
      },
      () => new Response("Not Found", { status: 404 }),
      () => Response.json({ banks: [{ bank_id: `${bankId}-other`, name: `${bankId}-other` }] }),
    ]) {
      const calls: string[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
          const method = init?.method ?? "GET";
          const u = String(url);
          calls.push(`${method} ${u}`);
          if (method === "GET" && u.endsWith("/config")) {
            return Response.json({ config: {}, overrides: {} });
          }
          if (method === "GET" && u.includes("/v1/default/banks?q=")) {
            return responder();
          }
          return Response.json({ ok: true });
        })
      );

      const client = new HindsightClient({
        apiUrl: "http://hs.test",
        bank: bankId,
        displayName: "chat",
      });
      await client.configureBankSettings();
      expect(calls.some((c) => c.startsWith("PUT "))).toBe(false);
    }
  });

  it("swallows PUT errors best-effort and does not log success on PUT 404", async () => {
    const bankId = `project-${UUID_V7}`;
    const logs: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        const method = init?.method ?? "GET";
        const u = String(url);
        if (method === "GET" && u.endsWith("/config")) {
          return Response.json({ config: {}, overrides: {} });
        }
        if (method === "GET" && u.includes("/v1/default/banks?q=")) {
          return Response.json({ banks: [{ bank_id: bankId, name: bankId }] });
        }
        if (method === "PUT") {
          return new Response(JSON.stringify({ detail: "Not Found" }), { status: 404 });
        }
        return Response.json({ ok: true });
      })
    );

    const client = new HindsightClient({
      apiUrl: "http://hs.test",
      bank: bankId,
      displayName: "chat",
      log: (m) => logs.push(m),
    });
    await expect(client.configureBankSettings()).resolves.toBeUndefined();
    expect(logs.some((m) => m.includes("set display name"))).toBe(false);
  });

  it("skips display-name requests immediately on HTTP 429 even with high rateLimitPatienceMs", async () => {
    const bankId = `project-${UUID_V7}`;
    let listCalls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        const method = init?.method ?? "GET";
        const u = String(url);
        if (method === "GET" && u.endsWith("/config")) {
          return Response.json({ config: {}, overrides: {} });
        }
        if (method === "GET" && u.includes("/v1/default/banks?q=")) {
          listCalls++;
          return new Response("rate limited", { status: 429, headers: { "Retry-After": "60" } });
        }
        return Response.json({ ok: true });
      })
    );

    const client = new HindsightClient({
      apiUrl: "http://hs.test",
      bank: bankId,
      displayName: "chat",
      rateLimitPatienceMs: 60_000,
    });
    const t0 = Date.now();
    await expect(client.configureBankSettings()).resolves.toBeUndefined();
    expect(listCalls).toBe(1);
    expect(Date.now() - t0).toBeLessThan(2_000);
  });

  it("writes PUT { name } directly after reset and skips all display-name calls when manage: false or displayName is unset", async () => {
    const bankId = `project-${UUID_V7}`;
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        const method = init?.method ?? "GET";
        const u = String(url);
        calls.push(`${method} ${u}`);
        return Response.json({ ok: true });
      })
    );

    const withName = new HindsightClient({
      apiUrl: "http://hs.test",
      bank: bankId,
      displayName: "chat",
    });
    await withName.configureBankSettings({ manage: false });
    expect(calls).toEqual([]);

    await withName.configureBankSettings({ reset: true });
    expect(calls).toEqual([
      `POST http://hs.test/v1/default/banks/${bankId}/import`,
      `PUT http://hs.test/v1/default/banks/${bankId}`,
    ]);

    calls.length = 0;
    const withoutName = new HindsightClient({
      apiUrl: "http://hs.test",
      bank: "coding-agent::chat",
    });
    await withoutName.configureBankSettings();
    expect(calls.some((c) => c.includes("/v1/default/banks?q=") || c.startsWith("PUT "))).toBe(
      false
    );
  });
});
