/**
 * Dynamic bank resolution — which memory bank does THIS directory belong to?
 *
 * Coding memory is per-REPOSITORY: by default the bank id is derived from the git repo the
 * working directory lives in, worktree-aware — every linked worktree of a repo resolves to the
 * main worktree's basename and therefore shares one bank.
 *
 * Resolution order:
 *   1. `mapPathToBank` — absolute path -> bank; LONGEST matching prefix wins, so mapping a
 *      repo root covers every subdirectory and linked worktree of that repo.
 *      Overrides everything, including an explicit bankId.
 *   2. static — when `dynamicBankId` is false, or left unset WITH an explicit `bankId`
 *      (the benchmark harness and single-bank setups).
 *   3. dynamic — `bankIdTemplate` (default "coding-agent::{gitProject}") with placeholders:
 *        {gitProject}  worktree-aware repo name (all worktrees share it; outside a repo: the
 *                      basename of the directory the SESSION started in, not the agent's live cwd)
 *        {projectId}   validated RFC 9562 UUID from `.agents/project-id` when `projectIdFile: true`
 *                      and the canonical project root is trusted (`optInPaths` for bank routing;
 *                      `optInPaths` or `mapPathToBank` for retain/recall stamps), otherwise falls
 *                      back to `{gitProject}`
 *        {project}     working-directory basename (no git involved)
 *        {harness}     the entry point asking ("opencode", "claude-code", "codex", "antigravity-cli", ...)
 *        {channel}     $HINDSIGHT_CHANNEL_ID or "default"
 *        {user}        $HINDSIGHT_USER_ID or "anonymous"
 *      e.g. "hindsight-{gitProject}" or "{harness}-{gitProject}" to split per agent. The default
 *      is harness-neutral "coding-agent::{gitProject}" so every coding agent shares ONE memory per repo.
 *
 * The repository probe (core/git-layout.ts) reads the repository layout off disk and answers one
 * of three things: this repo, no repo, or "could not tell". Only "no repo" reaches the basename
 * fallback — a probe that FAILED makes resolution throw `BankResolutionError`, and the lifecycle
 * hooks skip the session (`deriveBankIdOrSkip`). Guessing there is how a linked worktree ended up
 * with a permanent bank of its own (#3950): a skipped session is recoverable, a scattered one is not.
 */
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, normalize, sep } from "node:path";
import { diag } from "./diag";
import {
  errorCode,
  isTransientFsError,
  probeGitLayout,
  TransientFsError,
  withTransientRetry,
  type GitLayout,
} from "./git-layout";
import { log } from "./log";
import { readProjectIdFromRoots } from "./project-id";
import { applyTemplate } from "./template";

export interface BankConfig {
  bankId?: string;
  dynamicBankId?: boolean;
  bankIdTemplate?: string;
  mapPathToBank?: Record<string, string>;
  resolveWorktrees?: boolean; // default true: worktrees share the main repo's bank
  projectIdFile?: boolean; // default false: opt-in `.agents/project-id` UUID lookup (requires trust whitelist)
  optInOnly?: boolean; // memory runs ONLY where opted in (see isOptedIn)
  optInPaths?: string[]; // directories opted in, matched as prefixes
}

const DEFAULT_BANK_NAME = "coding";
// Harness-NEUTRAL default so every coding agent (Claude, Codex, Cursor, opencode) shares ONE bank
// per repo — switch agents, keep your memory. Namespaced with `coding-agent::` to identify these
// banks and avoid collisions with other Hindsight banks. Deliberately NOT `{harness}::…` (that would
// split memory per agent, defeating cross-agent sharing).
const DEFAULT_TEMPLATE = "coding-agent::{gitProject}";

/**
 * The repository a directory belongs to — or WHY there is no answer.
 *
 * "This is not a repository" and "the probe did not complete" are different answers and only the
 * first may reach a fallback: mapping both to `null` is what forked linked worktrees into their
 * own banks (#3950).
 */
export type ProjectRoot =
  | { status: "resolved"; root: string }
  | { status: "absent" }
  | { status: "failed"; reason: string };

/** Thrown when a repository could not be identified because the PROBE failed. Callers on the
 *  retain path skip the session rather than invent a bank: a skipped session is recoverable, a
 *  session scattered into a bank nobody reads is not. */
export class BankResolutionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BankResolutionError";
  }
}

type ResolvedRepoRoots =
  | { status: "resolved"; mainRoot: string; worktreeRoot?: string }
  | { status: "absent" }
  | { status: "failed"; reason: string };

function resolveRepoRoots(directory: string): ResolvedRepoRoots {
  if (!directory) return { status: "absent" };
  const layout = probeGitLayout(directory);
  if (layout.status !== "resolved") return layout;
  const commonDir = layout.commonDir;
  // Clones + `git worktree add`: common-dir is `<main root>/.git`.
  if (basename(commonDir) === ".git") {
    return { status: "resolved", mainRoot: dirname(commonDir), worktreeRoot: layout.worktreeRoot };
  }

  // A bare-hub keeps its bare repository in a hidden plumbing directory (usually `.bare`), while a
  // standalone bare clone uses its directory name as the project identity.
  if (basename(commonDir).startsWith(".") && layout.bare) {
    return { status: "resolved", mainRoot: dirname(commonDir), worktreeRoot: layout.worktreeRoot };
  }

  // Preserve the historical name for standalone bare repositories such as `myrepo.git`.
  return { status: "resolved", mainRoot: commonDir, worktreeRoot: layout.worktreeRoot };
}

/** Main-worktree root for a directory inside a git repo (worktree- and bare-repo-aware). */
export function resolveProjectRoot(directory: string): ProjectRoot {
  const roots = resolveRepoRoots(directory);
  if (roots.status !== "resolved") return roots;
  return { status: "resolved", root: roots.mainRoot };
}

/** Worktree-aware repo name for DOCUMENT IDS (gitlog:<name>, commit context): all worktrees of a
 *  repo must produce the SAME name, or each worktree writes its own gitlog document into the
 *  shared bank (seen in the wild: gitlog:hindsight-wt7 next to gitlog:memory-poc). */
export function projectNameOf(directory: string, sessionRoot?: string): string {
  return gitProjectName(directory, true, sessionRoot);
}

/**
 * Project roots a harness exports into its hook process. Only Claude Code is known to export one,
 * so this is deliberately a list of ONE rather than a guess at nine names — the mechanism that
 * covers every harness is the ancestor walk in `nearestExistingDir`, not this.
 *
 * It earns its place for the case the walk cannot reach: a LINKED worktree (a sibling directory,
 * not a child of the repo) that has been deleted. Walking up from it lands outside the repository
 * entirely, while this variable still names it. The session root passed by the hook runtimes covers
 * the same case harness-neutrally when a session is what is being resolved.
 */
const PROJECT_ROOT_ENV = ["CLAUDE_PROJECT_DIR"] as const;

/**
 * The nearest ancestor of `directory` that still exists, or "" if none does.
 *
 * A hook runs after the fact, so the directory it reports can already be gone — an ephemeral
 * worktree removed once the task finished, a checkout moved or deleted mid-session. git can only
 * answer about a path that exists, so probing the vanished leaf fails and its basename — a
 * throwaway name like `agent-a33c4d63` — becomes the project identity, scattering memory into
 * orphan banks (#3110). Walking up finds the repository that contained it. Harness-agnostic: no
 * harness has to export anything for this to work.
 *
 * When the directory does exist this returns it unchanged, so the common path is untouched and no
 * existing bank moves.
 */
function nearestExistingDir(directory: string): string {
  let current = directory;
  while (current) {
    if (existsSync(current)) return current;
    const parent = dirname(current);
    if (parent === current) return "";
    current = parent;
  }
  return "";
}

/** Basename of a directory, or "unknown" — never the empty string. `basename("/")` is "", which
 *  would otherwise produce a bank id like `coding-agent::` that names nothing. */
function dirName(directory: string): string {
  return (directory && basename(directory)) || "unknown";
}

/**
 * The main-worktree root for a location, or null — ONE cascade, shared by the two things that ask
 * it: which repo names this bank (`gitProjectName`) and which repo's approval and mapping this
 * directory inherits (`lookupDirectories`). They used to walk their own copies, and the copies
 * disagreed: bank identity consulted the session root while approval did not, so a directory could
 * be named after a repo it was not allowed to be remembered for.
 *
 * The directory itself comes first (via the walk, a no-op when it exists), so anything git can
 * still resolve keeps its historical answer and no existing bank moves. The session root and the
 * exported roots are a last rescue, not a new source of truth — and both name the CURRENT
 * session's own project, so neither can reach a repo this session was not already working in.
 */
function mainWorktreeRoots(directory: string, sessionRoot = ""): ResolvedRepoRoots {
  const candidates = [
    nearestExistingDir(directory),
    sessionRoot,
    ...PROJECT_ROOT_ENV.map((v) => process.env[v] || ""),
  ];
  // A failure anywhere in the cascade is remembered but not returned early: a later candidate may
  // still answer, and only when NONE does does the difference between "no repository here" and
  // "could not tell" matter.
  let failure: ResolvedRepoRoots | null = null;
  for (const candidate of candidates) {
    if (!candidate) continue;
    const roots = resolveRepoRoots(candidate);
    if (roots.status === "resolved") return roots;
    if (roots.status === "failed") failure = roots;
  }
  return failure ?? { status: "absent" };
}

function mainWorktreeRoot(directory: string, sessionRoot = ""): ProjectRoot {
  const roots = mainWorktreeRoots(directory, sessionRoot);
  if (roots.status !== "resolved") return roots;
  return { status: "resolved", root: roots.mainRoot };
}

function probeFailed(directory: string, reason: string): BankResolutionError {
  return new BankResolutionError(
    `git probe failed for ${directory} (${reason}) — refusing to guess a bank id`
  );
}

function projectIdFailed(directory: string, reason: string): BankResolutionError {
  return new BankResolutionError(
    `project-id read failed for ${directory} (${reason}) — refusing to guess a bank id`
  );
}

function gitProjectName(directory: string, resolveWorktrees: boolean, sessionRoot = ""): string {
  if (resolveWorktrees) {
    const projectRoot = mainWorktreeRoot(directory, sessionRoot);
    if (projectRoot.status === "resolved") return basename(projectRoot.root);
    // The fallback below is right for a directory outside any repository and WRONG for a failed
    // probe inside one — for a linked worktree it names the worktree instead of the repo, forking
    // it into a bank of its own, forever and silently (#3950). Refuse to guess instead.
    if (projectRoot.status === "failed") {
      throw probeFailed(directory, projectRoot.reason);
    }
  }
  // Nothing git can name. `directory` is the agent's LIVE working directory and it moves during
  // normal work; inside a repo that was harmless because every subdirectory resolved back to the
  // root above, but a plain directory tree has no root to resolve to, so the bank id followed the
  // agent and one session was retained into a bank per directory it stepped into (#3563). Name the
  // directory the session STARTED in instead — a subdirectory earns its own bank by starting a
  // session there, not by being visited.
  return dirName(sessionRoot || directory);
}

/** A configured directory, `~`-expanded and normalised, without a trailing separator. */
export function configuredDir(dir: string): string {
  const expanded = dir === "~" || dir.startsWith("~/") ? join(homedir(), dir.slice(1)) : dir;
  return normalize(expanded).replace(new RegExp(`\\${sep}+$`), "");
}

/** Whether `directory` IS `configured`, or lives under it. Windows paths are case-insensitive, and
 *  a host's cwd often differs from the configured path in the drive letter alone (#6356). */
export function isWithin(
  directory: string,
  configured: string,
  platform: NodeJS.Platform = process.platform
): boolean {
  if (platform === "win32") {
    directory = directory.toLowerCase();
    configured = configured.toLowerCase();
  }
  return directory === configured || directory.startsWith(configured + sep);
}

/** Longest-prefix match of `directory` against the map's absolute paths (exact or ancestor). */
function mapLookup<T>(map: Record<string, T>, directory: string): T | undefined {
  const cwd = normalize(directory);
  let best: { len: number; value: T } | undefined;
  for (const [dir, value] of Object.entries(map)) {
    const p = configuredDir(dir);
    if (isWithin(cwd, p)) {
      if (!best || p.length > best.len) best = { len: p.length, value };
    }
  }
  return best?.value;
}

/** Current directory first, then its main Git root. Keeping the literal path first preserves an
 * explicit worktree-specific mapping while letting an approved checkout carry that approval to
 * linked worktrees outside the configured directory tree. Same cascade the bank name resolves
 * through, session root included, so approval and identity cannot disagree about which repo a
 * directory belongs to. */
function lookupDirectories(config: BankConfig, directory: string, sessionRoot = ""): string[] {
  const directories = [normalize(directory)];
  if (config.resolveWorktrees ?? true) {
    // Deliberately failure-tolerant, unlike bank naming: approval and mapping fall back to the
    // literal directory, which can only ever be narrower than the repo-wide answer.
    const projectRoot = mainWorktreeRoot(directory, sessionRoot);
    const normalizedRoot = projectRoot.status === "resolved" ? normalize(projectRoot.root) : "";
    if (normalizedRoot && normalizedRoot !== directories[0]) directories.push(normalizedRoot);
  }
  return directories;
}

/**
 * Whether memory may run for this directory at all.
 *
 * Off by default: without `optInOnly` every project gets memory, which is what makes the plugin
 * zero-setup. With it, the plugin stays inert — no bank, no retain, no seed — unless the directory
 * was named on purpose, which means one of:
 *
 *   - it is under an `optInPaths` entry (prefix-matched, so approving a directory approves the
 *     repos beneath it while each keeps its own dynamic bank), or
 *   - it is under a `mapPathToBank` entry, since routing a path to a named bank is already a
 *     deliberate declaration of that project.
 *
 * A bare `bankId` deliberately does NOT approve anything: it names a bank, not a project, so it
 * cannot express which work is allowed to be remembered. Under `optInOnly` an unlisted project is
 * inert even then — a privacy switch has to fail closed.
 */
export function isOptedIn(config: BankConfig, directory: string): boolean {
  if (!config.optInOnly) return true;
  if (!directory) return false;
  const directories = lookupDirectories(config, directory);
  if (
    directories.some((candidate) =>
      (config.optInPaths ?? []).some(
        (configured) => configured && isWithin(candidate, configuredDir(configured))
      )
    )
  )
    return true;
  const pathMap = config.mapPathToBank;
  return Boolean(pathMap && directories.some((candidate) => mapLookup(pathMap, candidate)));
}

/** The `paths.<prefix>` section for a directory, if any: longest prefix, checked against the
 *  directory first and then its main Git root, the same cascade as `mapPathToBank`, so a linked
 *  worktree outside the tree still gets its checkout's section. */
export function pathSection<T>(
  config: BankConfig,
  paths: Record<string, T> | undefined,
  directory: string
): T | undefined {
  if (!directory || !paths) return undefined;
  return lookupDirectories(config, directory)
    .map((candidate) => mapLookup(paths, candidate))
    .find((section) => section !== undefined);
}

/** The `mapPathToBank` destination for a directory, if any — resolution step 1, shared by
 *  `deriveBankId` and `bankProjectName` so the two cannot disagree about which step applied. */
function mappedBank(
  config: BankConfig,
  directory: string,
  sessionRoot?: string
): string | undefined {
  const pathMap = config.mapPathToBank;
  if (!directory || !pathMap) return undefined;
  return lookupDirectories(config, directory, sessionRoot)
    .map((candidate) => mapLookup(pathMap, candidate))
    .find((bank) => bank !== undefined);
}

type CanonicalPathResult =
  | { status: "resolved"; path: string }
  | { status: "absent" }
  | { status: "failed"; reason: string };

/** Resolve canonical realpath with retries on transient OS errors so `EMFILE`/`EAGAIN`/`EIO`
 *  during trust checking cannot silently demote a trusted repo to a basename fallback (#3950). */
function resolveCanonicalPath(path: string): CanonicalPathResult {
  const result = withTransientRetry(() => {
    try {
      return realpathSync(path).replace(new RegExp(`\\${sep}+$`), "");
    } catch (error) {
      if (isTransientFsError(error)) throw new TransientFsError(errorCode(error));
      return null;
    }
  });
  if (!result.ok) return { status: "failed", reason: result.reason };
  return result.value ? { status: "resolved", path: result.value } : { status: "absent" };
}

/** Whether `canonicalRoot` sits within `configured` (matching either its configured path or its
 *  resolved realpath, so symlinked optInPaths prefixes like macOS `/var` -> `/private/var` match
 *  while symlinks inside a trusted prefix pointing outside it are rejected). An unreachable or
 *  degraded prefix (e.g. an unrelated stale network mount) is treated as unmatched so it cannot
 *  block unrelated repositories; transient failures on the candidate root itself still fail closed. */
function matchesTrustedPrefix(canonicalRoot: string, configured: string): boolean {
  const expanded = configuredDir(configured);
  if (isWithin(canonicalRoot, expanded)) return true;
  const canonicalConfigured = resolveCanonicalPath(expanded);
  return (
    canonicalConfigured.status === "resolved" && isWithin(canonicalRoot, canonicalConfigured.path)
  );
}

type TrustCheckResult =
  | { status: "trusted" }
  | { status: "untrusted" }
  | { status: "failed"; reason: string };

/**
 * Whether one specific project root is trusted for `.agents/project-id`.
 *
 * Trust is always evaluated on the canonical (`realpath`) root that will actually be read — never
 * on a separate `cwd` that could differ from `sessionRoot`, point into a subdirectory of an
 * untrusted repo, or traverse a symlink out of the whitelist.
 */
function isRootTrustedForProjectId(
  root: string,
  config: BankConfig,
  allowMapPathToBank: boolean
): TrustCheckResult {
  const canonicalRoot = resolveCanonicalPath(root);
  if (canonicalRoot.status === "failed") return canonicalRoot;
  if (canonicalRoot.status === "absent") return { status: "untrusted" };

  const prefixes = [
    ...(config.optInPaths ?? []).filter(Boolean),
    ...(allowMapPathToBank && config.mapPathToBank ? Object.keys(config.mapPathToBank) : []),
  ];
  for (const configured of prefixes) {
    if (matchesTrustedPrefix(canonicalRoot.path, configured)) return { status: "trusted" };
  }
  return { status: "untrusted" };
}

type TrustedRootsResult = { status: "ok"; roots: string[] } | { status: "failed"; reason: string };

/**
 * Filter candidate `.agents/project-id` roots through the fail-closed trust whitelist.
 *
 * Reuses `optInPaths` (even when `optInOnly` is false), plus `mapPathToBank` when resolving
 * retain/recall stamps on mapped repos. A linked worktree inherits trust from its main checkout,
 * matching `isOptedIn`. Logs a warning when `optInPaths` is empty and no candidate root matched
 * an allowed trust source.
 */
function selectTrustedProjectIdRoots(
  candidates: { worktreeRoot?: string; mainRoot?: string; nonGitRoot?: string },
  config: BankConfig,
  opts: { allowMapPathToBank: boolean; warnOnEmptyWhitelist: boolean }
): TrustedRootsResult {
  const trusted: string[] = [];
  if (candidates.mainRoot) {
    const mainTrust = isRootTrustedForProjectId(
      candidates.mainRoot,
      config,
      opts.allowMapPathToBank
    );
    if (mainTrust.status === "failed") return mainTrust;
    const mainTrusted = mainTrust.status === "trusted";
    if (candidates.worktreeRoot) {
      if (mainTrusted) {
        trusted.push(candidates.worktreeRoot);
      } else {
        const wtTrust = isRootTrustedForProjectId(
          candidates.worktreeRoot,
          config,
          opts.allowMapPathToBank
        );
        if (wtTrust.status === "failed") return wtTrust;
        if (wtTrust.status === "trusted") trusted.push(candidates.worktreeRoot);
      }
    }
    if (mainTrusted) trusted.push(candidates.mainRoot);
  } else {
    const singleRoot = candidates.worktreeRoot ?? candidates.nonGitRoot ?? "";
    if (singleRoot) {
      const trust = isRootTrustedForProjectId(singleRoot, config, opts.allowMapPathToBank);
      if (trust.status === "failed") return trust;
      if (trust.status === "trusted") trusted.push(singleRoot);
    }
  }

  if (
    trusted.length === 0 &&
    opts.warnOnEmptyWhitelist &&
    (config.optInPaths ?? []).filter(Boolean).length === 0
  ) {
    log.warn(
      "project-id",
      "projectIdFile is enabled but optInPaths is empty — ignoring .agents/project-id (add trusted directory prefixes to optInPaths)"
    );
  }
  return { status: "ok", roots: trusted };
}

interface ProjectIdentity {
  /** Validated RFC 9562 UUID from a trusted `.agents/project-id`, if present. */
  projectId?: string;
  /** Human-readable project name for this resolved unit. */
  projectName: string;
}

interface ProjectIdentityOpts {
  allowMapPathToBank: boolean;
  warnOnEmptyWhitelist: boolean;
  /** Keep fallback worktree-aware in retain/recall stamps so `{projectId}` and `{gitProject}` agree
   *  even when `resolveWorktrees` is false. */
  stampWorktreeAwareFallback?: boolean;
}

/**
 * Resolve both the optional `.agents/project-id` UUID and the human-readable project name in one
 * pass, propagating transient git/fs probe failures as `BankResolutionError` (#3950).
 */
function resolveProjectIdentity(
  config: BankConfig,
  directory: string,
  sessionRoot: string,
  opts: ProjectIdentityOpts
): ProjectIdentity {
  const resolveWorktrees = config.resolveWorktrees ?? true;
  const projectIdEnabled = config.projectIdFile === true;

  if (resolveWorktrees) {
    const roots = mainWorktreeRoots(directory, sessionRoot);
    if (roots.status === "failed") throw probeFailed(directory, roots.reason);
    if (roots.status === "resolved") {
      const projectName = basename(roots.mainRoot);
      if (!projectIdEnabled) return { projectName };
      const trusted = selectTrustedProjectIdRoots(
        { worktreeRoot: roots.worktreeRoot, mainRoot: roots.mainRoot },
        config,
        opts
      );
      if (trusted.status === "failed") throw projectIdFailed(directory, trusted.reason);
      const read = readProjectIdFromRoots(trusted.roots);
      if (read.status === "failed") throw projectIdFailed(directory, read.reason);
      return { projectId: read.status === "found" ? read.id : undefined, projectName };
    }
    const nonGitRoot = sessionRoot || directory;
    const projectName = dirName(nonGitRoot);
    if (!projectIdEnabled) return { projectName };
    const trusted = selectTrustedProjectIdRoots({ nonGitRoot }, config, opts);
    if (trusted.status === "failed") throw projectIdFailed(directory, trusted.reason);
    const read = readProjectIdFromRoots(trusted.roots);
    if (read.status === "failed") throw projectIdFailed(directory, read.reason);
    return { projectId: read.status === "found" ? read.id : undefined, projectName };
  }

  // `resolveWorktrees: false`: never fall back to the main worktree root. When `projectIdFile` is
  // off we skip git probing entirely (matching `gitProjectName`). When `projectIdFile` is on we
  // mirror `mainWorktreeRoots`: probe `directory` first (so moving into another Git repo routes
  // to that repo rather than mixing its history into `sessionRoot`'s bank), rescue non-Git dirs
  // via `sessionRoot` (#3563), and refuse to guess on transient probe errors (#3950).
  const nonGitRoot = sessionRoot || directory;
  const resolveFallbackName = () =>
    opts.stampWorktreeAwareFallback
      ? gitProjectName(directory, true, sessionRoot)
      : dirName(nonGitRoot);
  if (!projectIdEnabled) return { projectName: resolveFallbackName() };

  const probeCandidates = [
    ...new Set([nearestExistingDir(directory), sessionRoot].filter(Boolean)),
  ];
  let layout: GitLayout = { status: "absent" };
  for (const candidate of probeCandidates) {
    const probe = probeGitLayout(candidate);
    if (probe.status === "resolved") {
      layout = probe;
      break;
    }
    // Fail immediately when the higher-priority candidate hits a persistent transient probe error
    // so a lower-priority candidate in another worktree cannot hijack the bank.
    if (probe.status === "failed") throw probeFailed(directory, probe.reason);
  }

  const worktreeRoot = layout.status === "resolved" ? layout.worktreeRoot : undefined;
  const targetRoot = worktreeRoot ?? nonGitRoot;
  const trusted = selectTrustedProjectIdRoots(
    worktreeRoot ? { worktreeRoot } : { nonGitRoot: targetRoot },
    config,
    opts
  );
  if (trusted.status === "failed") throw projectIdFailed(directory, trusted.reason);
  const read = readProjectIdFromRoots(trusted.roots);
  if (read.status === "failed") throw projectIdFailed(directory, read.reason);
  if (read.status === "found") {
    // Every subdirectory of this worktree resolves to the same UUID bank, so its readable name
    // must be the worktree root basename rather than whichever subdirectory the session started in.
    return { projectId: read.id, projectName: dirName(targetRoot) };
  }
  return { projectName: resolveFallbackName() };
}

/**
 * Value for `{projectId}` in retain/recall stamps: validated UUID from a trusted
 * `.agents/project-id` when `projectIdFile: true`, falling back seamlessly to worktree-aware
 * `{gitProject}` so both placeholders stay aligned on shared banks.
 */
export function projectIdOf(config: BankConfig, directory: string, sessionRoot?: string): string {
  const identity = resolveProjectIdentity(config, directory, sessionRoot ?? "", {
    allowMapPathToBank: true,
    warnOnEmptyWhitelist: true,
    stampWorktreeAwareFallback: true,
  });
  return identity.projectId ?? identity.projectName;
}

/** Derive the bank id for a working directory (see module doc for the resolution order). */
export function deriveBankId(
  config: BankConfig,
  directory: string,
  harness = "coding",
  /** Where the SESSION started, when the caller knows it (hook runtimes do — see
   *  `sessionRootDir`). A rescue for a live directory git cannot name: it resolves both the
   *  project the bank is named after (gitProjectName) and the checkout whose `mapPathToBank`
   *  entry this directory inherits (lookupDirectories). */
  sessionRoot?: string
): string {
  const mapped = mappedBank(config, directory, sessionRoot);
  if (mapped) return mapped;

  // dynamic by default — but an explicit bankId (without dynamicBankId: true) means "static".
  const dynamic = config.dynamicBankId ?? !config.bankId;
  if (!dynamic) return config.bankId || DEFAULT_BANK_NAME;

  const resolvers: Record<string, () => string> = {
    harness: () => harness,
    project: () => dirName(directory),
    gitProject: () => gitProjectName(directory, config.resolveWorktrees ?? true, sessionRoot),
    projectId: () => {
      const identity = resolveProjectIdentity(config, directory, sessionRoot ?? "", {
        allowMapPathToBank: false,
        warnOnEmptyWhitelist: true,
      });
      return identity.projectId ?? identity.projectName;
    },
    channel: () => process.env.HINDSIGHT_CHANNEL_ID || "default",
    user: () => process.env.HINDSIGHT_USER_ID || "anonymous",
  };
  return applyTemplate(config.bankIdTemplate || DEFAULT_TEMPLATE, resolvers, "bankIdTemplate");
}

/**
 * The repository a BANK is about, or undefined when no single repository is.
 *
 * Distinct from `deriveBankId`'s `{gitProject}` in what it is a property OF. Both read the session's
 * working directory, but a bank id derived from `{gitProject}` moves with the directory in lockstep
 * with this name, so the two can never disagree; a bank id that does NOT come from the directory —
 * a static `bankId`, a `mapPathToBank` destination, a template keyed on `{channel}` — can collect
 * several repositories, and naming one of them after whichever session happened to run last is how
 * the seeded pages ended up flipping their scope sentence between repos on every session
 * start (#4146). Callers write this into per-BANK state, so it may only be answered when the bank
 * and the repository are the same unit; `undefined` means "this bank is not one repo's" and leaves
 * the caller to name it some other way.
 *
 * For a `{projectId}` template, the bank still belongs to one repository and this returns the
 * human-readable repository/worktree name (never the raw UUID) so page queries remain natural
 * language. Note that renaming a local checkout triggers a one-time page scope re-sync, and two
 * separate local clones of the same UUID repo with different directory names will alternate their
 * directory names in page scopes.
 *
 * Deliberately failure-tolerant where `deriveBankId` refuses to guess: a probe that cannot name the
 * repository yields `undefined` rather than throwing, because the strict rule protects bank
 * IDENTITY (#3950) and nothing here decides which bank is written to.
 */
export function bankProjectName(
  config: BankConfig,
  directory: string,
  sessionRoot?: string
): string | undefined {
  if (mappedBank(config, directory, sessionRoot)) return undefined;

  const dynamic = config.dynamicBankId ?? !config.bankId;
  if (!dynamic) return undefined;

  // Only `{gitProject}` or `{projectId}` ties the id to a single repository. `{project}` is the
  // live directory basename and names a subdirectory as readily as a repo, so it does not qualify.
  const template = config.bankIdTemplate || DEFAULT_TEMPLATE;
  const usesProjectId = template.includes("{projectId}");
  if (!template.includes("{gitProject}") && !usesProjectId) return undefined;

  try {
    // Under `resolveWorktrees: true` (the default), the readable name is always `gitProjectName`
    // regardless of `.agents/project-id`, so skip unnecessary file I/O. Only `resolveWorktrees:
    // false` + `projectIdFile: true` needs `resolveProjectIdentity` to lift a worktree subdir's
    // page scope up to its worktree root basename when a UUID was read there.
    if (usesProjectId && config.resolveWorktrees === false && config.projectIdFile === true) {
      return resolveProjectIdentity(config, directory, sessionRoot ?? "", {
        allowMapPathToBank: false,
        warnOnEmptyWhitelist: false,
      }).projectName;
    }
    return gitProjectName(directory, config.resolveWorktrees ?? true, sessionRoot);
  } catch (error) {
    if (error instanceof BankResolutionError) return undefined;
    throw error;
  }
}

/**
 * Human-readable display label (`bank.name`) to seed when a UUID-keyed bank still carries the
 * server's default name, or undefined when the bank id is already human-readable or not tied to a
 * single repository.
 */
export function bankDisplayName(
  config: BankConfig,
  directory: string,
  sessionRoot?: string
): string | undefined {
  if (config.projectIdFile !== true) return undefined;
  if (mappedBank(config, directory, sessionRoot)) return undefined;

  const dynamic = config.dynamicBankId ?? !config.bankId;
  if (!dynamic) return undefined;

  const template = config.bankIdTemplate || DEFAULT_TEMPLATE;
  if (!template.includes("{projectId}")) return undefined;

  try {
    const identity = resolveProjectIdentity(config, directory, sessionRoot ?? "", {
      allowMapPathToBank: false,
      warnOnEmptyWhitelist: false,
    });
    return identity.projectId ? identity.projectName : undefined;
  } catch (error) {
    if (error instanceof BankResolutionError) return undefined;
    throw error;
  }
}

/**
 * `deriveBankId`, or null when the repository could not be identified — with a `warn` and a diag
 * event so the miss is diagnosable in minutes rather than by cross-referencing bank creation
 * timestamps against a log file.
 *
 * The lifecycle hooks (SessionStart, prompt, retain) use this: skipping a session loses one
 * session's memory and heals on the next hook, while guessing a bank id scatters it permanently.
 */
export function deriveBankIdOrSkip(
  config: BankConfig,
  directory: string,
  harness = "coding",
  sessionRoot?: string
): string | null {
  try {
    return deriveBankId(config, directory, harness, sessionRoot);
  } catch (error) {
    if (!(error instanceof BankResolutionError)) throw error;
    log.warn(harness, "bank unresolved: skipping (repository could not be identified)", {
      directory,
      error: error.message,
    });
    diag(harness, "bank_unresolved", { directory, error: error.message });
    return null;
  }
}
