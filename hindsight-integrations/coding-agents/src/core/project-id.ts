/**
 * Stable, tool-agnostic repository identity from `.agents/project-id`.
 *
 * A repository's directory name changes when it is renamed, moved, cloned into a worktree named
 * after a branch, or migrated across hosts — each of which splits its memory across banks when
 * `{gitProject}` is the only identifier. `.agents/project-id` carries a single immutable RFC 9562
 * UUID that stays constant across all of those changes.
 *
 * Fail-closed by design:
 *   - Only called for roots that already passed the trusted-path whitelist in `core/bank.ts`.
 *   - Resolves `realpath` on `.agents/project-id` and refuses targets escaping the project root.
 *   - Opens the descriptor non-blocking (on POSIX), verifies `fstat().isFile()`, reads at most
 *     `MAX_PROJECT_ID_BYTES + 1` bytes directly from the open fd, and strictly decodes UTF-8.
 *   - Retries transient filesystem errors (`EAGAIN`, `EMFILE`, `EIO`, …) via `withTransientRetry`
 *     and surfaces persistent failures distinctly from absence so bank resolution refuses to guess
 *     (#3950).
 *   - First non-empty, non-`#` line (trimmed, lowercased) MUST match the 36-char RFC 9562 UUID
 *     format. Invalid files are logged as warnings and ignored — never interpolated into a bank id.
 */
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from "node:fs";
import { join, normalize, sep } from "node:path";
import { errorCode, isTransientFsError, TransientFsError, withTransientRetry } from "./git-layout";
import { log } from "./log";

/** Canonical 36-character lowercase RFC 9562 UUID (version-agnostic: accepts UUIDv4, UUIDv7, …). */
const PROJECT_ID_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Guard against reading arbitrarily large files during a synchronous hook. */
const MAX_PROJECT_ID_BYTES = 4096;

/** Strict UTF-8 decoder: malformed byte sequences anywhere in the file fail closed. */
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

export type ProjectIdReadResult =
  | { status: "found"; id: string }
  | { status: "absent" }
  | { status: "failed"; reason: string };

/**
 * Parse `.agents/project-id` file contents.
 *
 * Scans line-by-line (LF or CRLF), skipping blank lines and `#` comments, then takes the first
 * effective line trimmed (which also strips a leading UTF-8 BOM) and lowercased. Returns the
 * validated 36-char lowercase UUID, or `null` when empty or malformed.
 */
export function parseProjectIdContent(content: string): string | null {
  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const normalized = trimmed.toLowerCase();
    return PROJECT_ID_UUID_RE.test(normalized) ? normalized : null;
  }
  return null;
}

function isWithinRoot(target: string, root: string): boolean {
  const normTarget = normalize(target);
  const normRoot = normalize(root).replace(new RegExp(`\\${sep}+$`), "");
  if (process.platform === "win32") {
    const t = normTarget.toLowerCase();
    const r = normRoot.toLowerCase();
    return t === r || t.startsWith(r + sep);
  }
  return normTarget === normRoot || normTarget.startsWith(normRoot + sep);
}

function readOnce(root: string): ProjectIdReadResult {
  let canonicalRoot: string;
  try {
    canonicalRoot = realpathSync(root);
  } catch (error) {
    if (isTransientFsError(error)) throw new TransientFsError(errorCode(error));
    return { status: "absent" };
  }

  const filePath = join(canonicalRoot, ".agents", "project-id");
  let realFilePath: string;
  try {
    realFilePath = realpathSync(filePath);
  } catch (error) {
    if (isTransientFsError(error)) throw new TransientFsError(errorCode(error));
    const code = errorCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") return { status: "absent" };
    log.warn("project-id", "could not resolve .agents/project-id", {
      path: filePath,
      error: code || String(error),
    });
    return { status: "absent" };
  }

  // Symlink escape check: `.agents/project-id` must stay within the trusted project root.
  if (!isWithinRoot(realFilePath, canonicalRoot)) {
    log.warn("project-id", "ignoring .agents/project-id pointing outside project root", {
      path: filePath,
      target: realFilePath,
    });
    return { status: "absent" };
  }

  let fd: number;
  try {
    const flags = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0);
    fd = openSync(realFilePath, flags);
  } catch (error) {
    if (isTransientFsError(error)) throw new TransientFsError(errorCode(error));
    const code = errorCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") return { status: "absent" };
    if (code === "EISDIR") {
      log.warn("project-id", "ignoring non-regular .agents/project-id", { path: filePath });
      return { status: "absent" };
    }
    log.warn("project-id", "could not open .agents/project-id", {
      path: filePath,
      error: code || String(error),
    });
    return { status: "absent" };
  }

  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      log.warn("project-id", "ignoring non-regular .agents/project-id", { path: filePath });
      return { status: "absent" };
    }
    if (st.size > MAX_PROJECT_ID_BYTES) {
      log.warn("project-id", "ignoring oversized .agents/project-id", {
        path: filePath,
        size: st.size,
      });
      return { status: "absent" };
    }

    // Read directly from the already-opened fd with a hard byte ceiling so concurrent file growth
    // cannot push past MAX_PROJECT_ID_BYTES.
    const buf = Buffer.allocUnsafe(MAX_PROJECT_ID_BYTES + 1);
    let total = 0;
    while (total < buf.length) {
      const n = readSync(fd, buf, total, buf.length - total, null);
      if (n === 0) break;
      total += n;
    }
    if (total > MAX_PROJECT_ID_BYTES) {
      log.warn("project-id", "ignoring oversized .agents/project-id", {
        path: filePath,
        size: total,
      });
      return { status: "absent" };
    }

    let raw: string;
    try {
      raw = UTF8_DECODER.decode(buf.subarray(0, total));
    } catch {
      log.warn("project-id", "ignoring invalid .agents/project-id (not valid UTF-8)", {
        path: filePath,
      });
      return { status: "absent" };
    }

    const parsed = parseProjectIdContent(raw);
    if (!parsed) {
      log.warn(
        "project-id",
        "ignoring invalid .agents/project-id (expected 36-char RFC 9562 UUID)",
        {
          path: filePath,
        }
      );
      return { status: "absent" };
    }
    return { status: "found", id: parsed };
  } catch (error) {
    if (isTransientFsError(error)) throw new TransientFsError(errorCode(error));
    log.warn("project-id", "could not read .agents/project-id", {
      path: filePath,
      error: errorCode(error) || String(error),
    });
    return { status: "absent" };
  } finally {
    try {
      closeSync(fd);
    } catch {
      /* ignore close errors */
    }
  }
}

/**
 * Read and validate `<root>/.agents/project-id` with transient-error retries.
 *
 * Returns `{ status: "found", id }`, `{ status: "absent" }` (missing or invalid — invalid files
 * log a warning), or `{ status: "failed", reason }` when transient OS errors persist.
 */
export function readProjectIdFile(root: string): ProjectIdReadResult {
  if (!root) return { status: "absent" };
  const result = withTransientRetry(() => readOnce(root));
  return result.ok ? result.value : { status: "failed", reason: result.reason };
}

/**
 * Try candidate project roots in priority order (e.g. current worktree, then main worktree),
 * returning the first valid UUID found. Duplicate roots are checked once (case-folded on Windows);
 * if a higher-priority root's file is missing or invalid (after logging a warning), the next root
 * is tried. A persistent transient read failure (`status: "failed"`) stops immediately rather than
 * silently falling through to a lower-priority root that could hold a different UUID.
 */
export function readProjectIdFromRoots(roots: readonly string[]): ProjectIdReadResult {
  const seen = new Set<string>();
  for (const root of roots) {
    if (!root) continue;
    const norm = normalize(root);
    const key = process.platform === "win32" ? norm.toLowerCase() : norm;
    if (seen.has(key)) continue;
    seen.add(key);
    const res = readProjectIdFile(root);
    if (res.status === "found" || res.status === "failed") return res;
  }
  return { status: "absent" };
}
