/**
 * state-lock — the repository's ONE single-flight file lock.
 *
 * Born as the capture lock (issue #189 fix A5, in capture.ts) and generalized
 * by #688 step 4 (PR M): the nightly's capture and the licence check-in both
 * need "one writer at a time over a state directory", and a second lock
 * IMPLEMENTATION would drift from the first (two staleness rules, two TOCTOU
 * behaviours). The code moved here verbatim — only the file name and the age
 * limit became parameters; `acquireCaptureLock` (capture.ts) keeps its name,
 * signature, constants and behaviour on top of this function.
 *
 * The lock is per FILE NAME, so two users do not collide: a nightly holding
 * `capture.lock` does not block a check-in holding `checkin.lock`, and
 * neither blocks the other.
 *
 * Staleness = dead pid OR lockfile mtime older than the caller's age limit.
 * Guards the EPERM case: a recycled pid owned by a long-lived root/other-user
 * process would otherwise read as "alive forever" and wedge the holder
 * silently (#189 review, fix 2).
 *
 * #749 adds the synchronous twin `acquireStateLockSync` (same discipline,
 * same pieces) for the state file's writer, whose read-modify-write is
 * synchronous code. The two existing asynchronous locks keep their names,
 * constants and refusal contract; the shared core they all run through
 * gained two race fixes the hammering state writers exposed (see
 * `isLockStale` and the identity re-verify in `tryAcquireOnce`), which
 * serve every lock alike.
 *
 * #819: release is token-checked and every removal of the lock file runs
 * under an advisory guard file (`<lock>.reclaim`). KNOWN RESIDUAL RACES,
 * accepted and not closed here:
 *   W1 - a remover paused for 5 s or more between its verify and its unlink
 *        (trigger: a process stopped/frozen inside a microsecond section)
 *        has its guard broken by another process; when it resumes it
 *        unlinks by path and creates its own lock: a real DOUBLE HOLD, not a
 *        benign overlap. The state writer's synchronous read-modify-write is
 *        the exposed user.
 *   W2 - breaking an abandoned guard is check-then-unlink, not atomic: two
 *        processes judging the same dead guard can both end up inside.
 * An older-version holder's release() is still the unconditional unlink until
 * that process restarts.
 *
 * #822: a lock file (or the removal guard file) that cannot be created
 * (ENOSPC, EROFS, EACCES, EMFILE...) makes `acquireStateLock` and
 * `acquireStateLockSync` THROW `StateLockError`; the core used to answer a
 * no-op release, i.e. "held". The core answers null only for a live,
 * non-stale holder (EEXIST) or a busy removal guard, and a vanished directory
 * (ENOENT on the create) is recreated and retried once. The ONE place a fault
 * becomes null again is `acquireCaptureLock` (capture.ts), by design: every
 * capture-lock caller's null path is "skip this run", it prints the cause on
 * its own error line first, and none of them may run without the lock.
 */

import { randomBytes } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, writeSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

/** The poll cadence while waiting out another live holder — a module
 *  constant, not a caller's dial (every waiter polls alike). */
const LOCK_POLL_MS = 2000;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * #822: the lock file could not be created or written for a reason that is
 * NOT "someone else holds it" — a full disk (ENOSPC), a read-only or
 * unwritable directory (EROFS, EACCES), descriptor exhaustion (EMFILE), an
 * I/O error. The acquire functions THROW this instead of returning a
 * release: the caller never held the lock, and returning one (the pre-#822
 * behaviour) made every caller proceed as though it had mutual exclusion.
 * In the core, `null` means a live holder (or a busy removal guard) is there,
 * never a fault; the one wrapper that maps a fault to null is
 * `acquireCaptureLock` (capture.ts) — see the module header.
 */
export class StateLockError extends Error {
  readonly code: string | undefined;
  readonly lockPath: string;
  constructor(lockPath: string, cause: unknown) {
    const code = (cause as NodeJS.ErrnoException | null)?.code;
    const detail = cause instanceof Error ? cause.message : String(cause);
    super(`cannot create the lock file ${lockPath}${code ? ` (${code})` : ""}: ${detail}`);
    this.name = "StateLockError";
    this.code = code;
    this.lockPath = lockPath;
    this.cause = cause;
  }
}

export interface StateLockOptions {
  /** The lock file's name, inside `stateDir`. */
  file: string;
  /** A lock older than this is stale REGARDLESS of the recorded pid. */
  ttlMs: number;
  /** How long to wait out a live holder before giving up (0 = fail fast). */
  waitMs: number;
}

/**
 * Acquire an exclusive lock for `stateDir` under `options.file`. Returns a
 * release function, or null if another LIVE, non-stale holder holds it after
 * waiting up to `options.waitMs`. Throws `StateLockError` when the lock file
 * cannot be created for any other reason (#822) — never a release the caller
 * does not hold.
 *
 * A stale lock is reclaimed (with a re-verify + O_EXCL re-race to narrow the
 * TOCTOU window, fix 12). `waitMs` lets a caller wait out a transient
 * overlap instead of being refused; pass 0 to fail fast.
 */
export async function acquireStateLock(
  stateDir: string,
  options: StateLockOptions,
): Promise<(() => void) | null> {
  // The RESOLVED lock path: one directory reached by two spellings (a
  // relative and an absolute one) is one lock, not two (#749 fix round 1).
  const lockPath = resolve(join(stateDir, options.file));
  try {
    mkdirSync(stateDir, { recursive: true });
  } catch {
    /* best effort */
  }
  const deadline = Date.now() + options.waitMs;
  for (;;) {
    const release = tryAcquireOnce(lockPath, options.ttlMs);
    if (release) return release;
    if (Date.now() >= deadline) return null;
    await sleep(Math.max(1, Math.min(LOCK_POLL_MS, deadline - Date.now())));
  }
}

/**
 * TEST SEAM (named for what it is): called between a reclaimer's first look
 * at a possibly-stale lock and its re-verify — the exact window of the race
 * the identity re-verify closes, where a holder releasing and re-acquiring
 * keeps its own pid on a NEW file and a reclaimer that judged the OLD file
 * stale must not unlink the fresh one. Production never sets it; only tests
 * do, to make that microsecond interleaving deterministic.
 */
let lockLookHook: (() => void) | null = null;

/** The test seam's setter — see `lockLookHook`. */
export function setLockLookHookForTests(fn: (() => void) | null): void {
  lockLookHook = fn;
}

/**
 * TEST SEAM (#819): called after a reclaimer's re-verify succeeded and
 * before it removes the file it judged stale — the window in which a
 * competing reclaimer, or a releasing holder, could act on the same file.
 * Production never sets it.
 */
let lockRemoveHook: (() => void) | null = null;

/** The test seam's setter — see `lockRemoveHook`. */
export function setLockRemoveHookForTests(fn: (() => void) | null): void {
  lockRemoveHook = fn;
}

/** One acquire attempt: create-if-free, else reclaim-if-stale. */
function tryAcquireOnce(lockPath: string, ttlMs: number): (() => void) | null {
  // The content THIS hold wrote (`<pid>:<nonce>`); null until our create
  // succeeds. Release removes the file only while it still holds exactly this.
  let ownToken: string | null = null;
  const release = () => {
    if (ownToken !== null) releaseOwnHold(lockPath, ownToken);
    ownToken = null; // idempotent: a second call never touches a later hold
  };

  let dirRecreated = false;
  const create = (): boolean => {
    let fd: number | null = null;
    try {
      fd = openSync(lockPath, "wx"); // O_CREAT | O_EXCL
      const token = `${process.pid}:${randomBytes(8).toString("hex")}`; // pid + a per-hold nonce (see readLockToken)
      writeSync(fd, token);
      ownToken = token;
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
      if (fd === null && (err as NodeJS.ErrnoException).code === "ENOENT" && !dirRecreated) {
        // The expected race: the state directory vanished between the
        // caller's mkdir and our open. Recreate it and retry the create ONCE
        // (a second ENOENT is a real fault and surfaces).
        dirRecreated = true;
        mkdirSync(dirname(lockPath), { recursive: true });
        return create();
      }
      // A write that fails after the open succeeded (a full disk) must not
      // leave the file we just created standing empty — it would wedge
      // every waiter for the empty-pid grace — nor leak the descriptor.
      // The file is OURS: we hold the O_EXCL create, and a young empty lock
      // is never reclaimed by anyone else inside the grace.
      if (fd !== null) {
        try {
          unlinkSync(lockPath);
        } catch {
          /* already gone */
        }
      }
      throw err;
    } finally {
      if (fd !== null) {
        try {
          closeSync(fd);
        } catch {
          /* already closed */
        }
      }
    }
  };

  try {
    if (create()) return release;

    // Lock exists — read the holder pid AND the file's identity, and decide
    // staleness on that one look.
    const holderPid = readLockPid(lockPath);
    const holderToken = readLockToken(lockPath);
    const holderStat = statOf(lockPath);
    if (!isLockStale(holderPid, holderStat, ttlMs)) return null; // live, recent → held
    lockLookHook?.(); // test seam — see its declaration

    // Stale. Re-verify the SAME pid is still on the SAME FILE (dev + inode
    // + mtime + the hold's own nonce) before unlinking and re-racing the O_EXCL create. The pid
    // alone is not enough (#749): a holder that released and immediately
    // re-acquired leaves its OWN pid on a NEW file, and unlinking that
    // steals the fresh hold — two holders, lost updates. A different file
    // or pid means another reclaimer moved first; a fresh holder makes our
    // create lose (EEXIST) → null (fix 12).
    //
    // The stat identity alone is NOT unique (#814): on ext4 a file created
    // right after an unlink reuses the freed inode number, and the mtime is
    // taken from the kernel's coarse clock (a few ms), so a release-and-
    // re-acquire inside one tick yields an identical (dev, ino, mtime). Only
    // content can tell the two holds apart, hence the nonce in the file.
    // The remove-and-recreate runs under the reclaim guard (#819): a
    // re-verify followed by an unlink is two syscalls, and a competing
    // reclaimer (or a releasing holder) acting between them would have us
    // unlink ITS fresh file. The guard serializes every removal of the lock
    // file; creation needs none (O_EXCL succeeds only on an absent file, and
    // the file is only ever made absent under the guard, by a remover that
    // verified the content immediately before). Guard busy = another remover
    // is mid-flight: answer "held", the poll retries.
    const guard = acquireRemovalGuard(lockPath);
    if (!guard) return null;
    try {
      // Re-verify UNDER the guard: nothing else can remove or replace the
      // file from here on, so this read is the content we unlink.
      if (
        readLockPid(lockPath) !== holderPid ||
        readLockToken(lockPath) !== holderToken ||
        !sameStat(statOf(lockPath), holderStat)
      ) {
        return null;
      }
      lockRemoveHook?.(); // test seam — see its declaration
      try {
        unlinkSync(lockPath);
      } catch {
        /* already gone */
      }
      return create() ? release : null;
    } finally {
      guard();
    }
  } catch (err) {
    // The filesystem refused the lock file (#822). The pre-#822 code returned
    // `release` here — a no-op, since no create had succeeded — which told
    // the caller it held the lock when it did not: every caller then
    // proceeded without mutual exclusion on a full or read-only disk. Surface
    // the failure; each caller decides what it means (none may claim a hold).
    throw err instanceof StateLockError ? err : new StateLockError(lockPath, err);
  }
}

// ---------------------------------------------------------------------------
// The removal guard and the token-checked release (#819)
// ---------------------------------------------------------------------------

/** A removal guard older than this, or held by a dead pid, was abandoned by a
 *  crashed remover and is broken. Its critical section is a read, an unlink
 *  and a create — microseconds — so 5 s is far beyond any live hold. */
const REMOVAL_GUARD_STALE_MS = 5_000;

/** How long a RELEASE waits for a busy guard before falling back to the
 *  token-checked unguarded removal (never leaving the lock standing). */
const RELEASE_GUARD_WAIT_MS = 1_000;

/**
 * Try once to take the advisory removal guard `<lock>.reclaim` (O_EXCL), or
 * null when another live remover holds it. Throws `StateLockError` when the
 * guard file cannot be created for any other reason (#822). An abandoned guard (dead pid, or
 * older than REMOVAL_GUARD_STALE_MS) is broken once and re-tried. Returns the
 * guard's own token-checked release.
 */
function acquireRemovalGuard(lockPath: string): (() => void) | null {
  const guardPath = `${lockPath}.reclaim`;
  for (let attempt = 0; attempt < 2; attempt++) {
    let fd: number | null = null;
    try {
      fd = openSync(guardPath, "wx");
      const token = `${process.pid}:${randomBytes(8).toString("hex")}`;
      writeSync(fd, token);
      return () => {
        // Token-checked: a guard we froze on past the stale limit may have
        // been broken and re-taken by someone else.
        try {
          if (readLockToken(guardPath) === token) unlinkSync(guardPath);
        } catch {
          /* already gone */
        }
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
        // The guard cannot be created (full disk, read-only, EACCES, ...). This
        // is NOT "another remover is mid-flight": answering null here made a
        // stale lock in an unwritable directory read as held for ever (#822).
        // Surface it; tryAcquireOnce lets it propagate, and a release (which
        // never throws) falls back to its token-checked unguarded removal.
        if (fd !== null) {
          try {
            unlinkSync(guardPath);
          } catch {
            /* nothing to clean */
          }
        }
        throw new StateLockError(guardPath, err);
      }
    } finally {
      if (fd !== null) {
        try {
          closeSync(fd);
        } catch {
          /* already closed */
        }
      }
    }
    // The guard exists: live remover, or a crashed one's leftover?
    const pid = readLockPid(guardPath);
    const judged = readLockToken(guardPath);
    const st = statOf(guardPath);
    if (st === null) continue; // vanished under the look — retry the create
    const abandoned = pid
      ? !isProcessAlive(pid) || Date.now() - st.mtimeMs > REMOVAL_GUARD_STALE_MS
      : Date.now() - st.mtimeMs > EMPTY_PID_LOCK_GRACE_MS;
    if (!abandoned) return null;
    // Break it only while it is still the very file we judged.
    try {
      if (readLockToken(guardPath) === judged && sameStat(statOf(guardPath), st)) unlinkSync(guardPath);
    } catch {
      /* raced — retry */
    }
  }
  return null;
}

/**
 * Release one hold: remove the lock file ONLY while it still holds exactly
 * our token, under the removal guard so the check and the unlink cannot be
 * split by a reclaimer. Never throws. A file with other content (the
 * reclaimer's live hold, partial or empty content) or an unreadable one is
 * left alone — conservatively: a stale leftover expires by pid/age, a stolen
 * live lock cannot be given back.
 */
function releaseOwnHold(lockPath: string, token: string): void {
  // NOTE: under guard contention this may block the event loop for up to
  // RELEASE_GUARD_WAIT_MS (syncSleep) - release is synchronous by contract.
  try {
    if (readLockToken(lockPath) !== token) return; // gone, or not ours any more
    const deadline = Date.now() + RELEASE_GUARD_WAIT_MS;
    let guard: (() => void) | null = null;
    let guardFault = false; // the guard file cannot be created at all: waiting will not help
    try {
      guard = acquireRemovalGuard(lockPath);
    } catch {
      guardFault = true;
    }
    while (!guard && !guardFault && Date.now() < deadline) {
      syncSleep(5);
      try {
        guard = acquireRemovalGuard(lockPath);
      } catch {
        guardFault = true;
      }
    }
    try {
      // With the guard held this read is final; without it (the guard stayed
      // busy a full second) it is the best check available, no worse than
      // the window before the guard existed.
      if (readLockToken(lockPath) === token) unlinkSync(lockPath);
    } finally {
      guard?.();
    }
  } catch {
    /* release never throws: already gone, unreadable, or the fs refused */
  }
}

// ---------------------------------------------------------------------------
// The synchronous acquisition (#749) — the state file's writer lock
// ---------------------------------------------------------------------------

/**
 * A REAL sleep for the synchronous waiter — `Atomics.wait` on a small
 * SharedArrayBuffer, short and growing, never a busy spin. The state writer
 * runs on the daemon's request paths (the token meter after each
 * synchronous distill); a spin would burn a core for the whole wait on
 * every contended write while blocking the event loop exactly as long.
 */
const syncWaitBuf = new Int32Array(new SharedArrayBuffer(4));
function syncSleep(ms: number): void {
  Atomics.wait(syncWaitBuf, 0, 0, ms);
}

/**
 * The in-process re-entrancy depths, keyed by lock path. Only the
 * SYNCHRONOUS acquisition consults this map: the state writer's updater may
 * itself write state (a whole-file save inside a read-modify-write), and the
 * same process must not wait on its own hold. The asynchronous acquisitions
 * (the capture and check-in locks) keep their exact behaviour — refusal,
 * not re-entrancy, is their single-flight contract.
 */
const syncLockDepths = new Map<string, number>();

/**
 * The synchronous twin of `acquireStateLock` (#749), for callers whose whole
 * read-modify-write is synchronous code — the state file's writer. The SAME
 * discipline through the SAME `tryAcquireOnce` (create-if-free with the
 * process id, the same staleness rule, the same re-verify before a
 * reclaim); only the waiting differs, because a synchronous waiter cannot
 * await: it sleeps in short, growing slices between attempts, bounded by
 * `options.waitMs` in TOTAL.
 *
 * Returns a release function, or null when a live, non-stale holder still
 * holds the lock at the deadline — the caller decides what an unguarded
 * write means (state.ts proceeds and says so in one line). Throws
 * `StateLockError` when the lock file cannot be created (#822).
 */
export function acquireStateLockSync(
  stateDir: string,
  options: StateLockOptions,
): (() => void) | null {
  // The RESOLVED lock path, like the asynchronous twin: the re-entrancy
  // depth below is keyed by it, so one directory spelled two ways (a
  // relative and an absolute spelling) stays ONE hold for its own process.
  const lockPath = resolve(join(stateDir, options.file));

  // Re-entrant hold by this process: stack the release, never re-create the
  // lock file (the outermost hold owns it).
  const depth = syncLockDepths.get(lockPath) ?? 0;
  if (depth > 0) {
    syncLockDepths.set(lockPath, depth + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const d = (syncLockDepths.get(lockPath) ?? 1) - 1;
      if (d <= 0) syncLockDepths.delete(lockPath);
      else syncLockDepths.set(lockPath, d);
    };
  }

  try {
    mkdirSync(stateDir, { recursive: true });
  } catch {
    /* best effort */
  }
  const deadline = Date.now() + options.waitMs;
  let slice = 2; // ms — short and growing (see syncSleep)
  for (;;) {
    const release = tryAcquireOnce(lockPath, options.ttlMs);
    if (release) {
      syncLockDepths.set(lockPath, 1);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        syncLockDepths.delete(lockPath);
        release(); // the outermost hold unlinks the lock file
      };
    }
    if (Date.now() >= deadline) return null;
    syncSleep(Math.max(1, Math.min(slice, deadline - Date.now())));
    slice = Math.min(slice * 2, 50);
  }
}

/** Read the recorded pid, or 0 if unreadable/absent. */
function readLockPid(lockPath: string): number {
  try {
    const pid = parseInt(readFileSync(lockPath, "utf-8").trim(), 10);
    return Number.isFinite(pid) ? pid : 0;
  } catch {
    return 0;
  }
}

/**
 * The lock file's full recorded content (`<pid>:<nonce>`, or a bare `<pid>`
 * from a file written before #814), or null when unreadable/absent. Compared
 * as an opaque string: it is the one part of a hold's identity that a
 * release-and-re-acquire always changes, whatever the filesystem does with
 * inode numbers and timestamps. `readLockPid` still reads the leading pid
 * (parseInt stops at the colon), so older readers and bare-pid files keep
 * working.
 */
function readLockToken(lockPath: string): string | null {
  try {
    return readFileSync(lockPath, "utf-8");
  } catch {
    return null;
  }
}

/** The lock file's identity, or null when it cannot be stat'ed. */
type LockStat = { dev: number; ino: number; mtimeMs: number } | null;

function statOf(lockPath: string): LockStat {
  try {
    const s = statSync(lockPath);
    return { dev: s.dev, ino: s.ino, mtimeMs: s.mtimeMs };
  } catch {
    return null;
  }
}

/** Same file, unchanged since the first look (inode + mtime). */
function sameStat(a: LockStat, b: LockStat): boolean {
  return a !== null && b !== null && a.dev === b.dev && a.ino === b.ino && a.mtimeMs === b.mtimeMs;
}

/**
 * The grace for a lock file with NO pid. Creation is open-then-write — a
 * matter of microseconds — so a no-pid file younger than this is a create
 * still in progress and is waited on; an older one is abandoned (its writer
 * died, or the disk refused the write, between creating the file and
 * filling it) and is reclaimed by AGE alone. 5 s sits far above any real
 * creation and far below every lock's own age limit (the state writer's
 * 60 s, the check-in's 15 minutes), so no lock's wait ever has to outlast
 * it: the attempt AFTER the grace reclaims.
 */
const EMPTY_PID_LOCK_GRACE_MS = 5_000;

/**
 * Stale = a DEAD pid, OR the lockfile older than the caller's limit (fix 2).
 *
 * A no-pid file is judged by the grace above, not the caller's limit (#749
 * fix round 1: the first round answered "not stale" for every empty file,
 * so one abandoned empty lock defeated the state writer for good and
 * refused the capture and check-in locks for ever). A lock file that CANNOT
 * be stat'ed is not stale either: it vanished under the look (its holder
 * released), and the identity re-verify decides — answering stale here
 * would have the caller unlink whatever file is there NOW, which may be a
 * fresh holder's.
 */
function isLockStale(holderPid: number, st: LockStat, ttlMs: number): boolean {
  if (st === null) return false; // vanished — the re-verify decides
  if (!holderPid) {
    // The creation gap: young = a create in progress (wait); old =
    // abandoned (reclaim by age alone).
    return Date.now() - st.mtimeMs > EMPTY_PID_LOCK_GRACE_MS;
  }
  if (!isProcessAlive(holderPid)) return true;
  return Date.now() - st.mtimeMs > ttlMs;
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // ESRCH = no such process; EPERM = exists but not ours (still alive).
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

// ---------------------------------------------------------------------------
// The check-in's own named lock (#688 step 4, PR N)
// ---------------------------------------------------------------------------

/** The single-flight lock: a different FILE from the nightly's `capture.lock`
 *  (the two never block each other), an age limit far beyond one attempt
 *  (which the 10 s timeout bounds), and a wait that lets a hand-run check-in
 *  sit out a coincidental overlap with the daemon's timer instead of being
 *  refused.
 *
 *  The constants and the default acquisition lived in checkin-client.ts until
 *  the license import command joined the lock's holders (#688 step 4, PR N):
 *  the command's runner is license-cli.ts, and the writer it calls
 *  (lease-store.ts) must not import the check-in client (the client imports
 *  the store), so the ONE definition of the check-in's lock moved here — the
 *  lock module, beside `acquireStateLock` and the capture lock it
 *  generalizes. checkin-client.ts re-exports all four under the names it
 *  always used. */
export const CHECKIN_LOCK_FILE = "checkin.lock";
export const CHECKIN_LOCK_TTL_MS = 15 * 60_000;
export const CHECKIN_LOCK_WAIT_MS = 15_000;

/** Acquire `checkin.lock` with the check-in's own age limit and wait — the
 *  one lock every writer of the check-in's files takes (the attempt, the key
 *  switch, the manual import), so all three serialize against each other. */
export function acquireCheckinLock(stateDir: string): Promise<(() => void) | null> {
  return acquireStateLock(stateDir, {
    file: CHECKIN_LOCK_FILE,
    ttlMs: CHECKIN_LOCK_TTL_MS,
    waitMs: CHECKIN_LOCK_WAIT_MS,
  });
}
