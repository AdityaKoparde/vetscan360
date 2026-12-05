// VETSCAN 360 — the Supabase side of the store, and the outbox that keeps
// Firestore and Supabase in step.
//
// js/store.js asks Supabase first (through /api/data, which checks the account's
// Firebase token and holds the database key server-side). Firestore is written
// alongside as the backup. When Supabase cannot be reached the change goes to
// Firestore and is dropped in the outbox here; the next successful call replays
// it, so a Supabase outage delays a write instead of losing it.
//
// The outbox lives in localStorage on purpose: it must survive a reload, and it
// holds the same records the person just typed, nothing secret.
// ------------------------------------------------------------------

import { USE_FIREBASE, DATA_SOURCE } from "./config.js";

const LS_OUTBOX = "vetscan360.outbox";
const MAX_OUTBOX = 40;

/** True when pets, reports and registrations go to Supabase first. */
export const supabasePrimary = () => Boolean(USE_FIREBASE) && DATA_SOURCE === "supabase";

class RemoteError extends Error {
  constructor(status, reason) {
    super(`Supabase answered ${status} (${reason})`);
    this.status = status;
    this.reason = reason;
  }
}

/** POST /api/data with the account's Firebase token. Throws RemoteError. */
export async function sbCall(token, op, args = {}) {
  if (!token) throw new RemoteError(401, "auth");
  let res;
  try {
    res = await fetch("/api/data", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ op, ...args }),
      cache: "no-store",
    });
  } catch {
    throw new RemoteError(0, "network");
  }
  const data = await res.json().catch(() => null);
  if (!res.ok || !data?.ok) throw new RemoteError(res.status, data?.reason || "upstream");
  return data;
}

const readQueue = () => {
  try {
    const list = JSON.parse(localStorage.getItem(LS_OUTBOX) ?? "[]");
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
};

const writeQueue = (list) => {
  try { localStorage.setItem(LS_OUTBOX, JSON.stringify(list.slice(-MAX_OUTBOX))); }
  catch { /* storage full or blocked: the Firestore copy is still there */ }
};

/** Hold a change that Supabase did not accept, for the next successful call. */
export function queueOp(op, args = {}) {
  const list = readQueue().filter((entry) => !(entry.op === op && entry.key === (args.id || args.pet?.id || args.report?.id)));
  list.push({ op, args, key: args.id || args.pet?.id || args.report?.id || "", at: Date.now() });
  writeQueue(list);
}

export const pendingOps = () => readQueue().length;

/**
 * Replay everything Supabase missed. Returns the number of changes that went
 * through. Safe to call after any successful write: the server upserts by id,
 * so replaying a change that already landed changes nothing.
 *
 * A refusal (400 / 403 / 404) will not change however often it is retried, so
 * that entry is dropped: one stale operation used to sit at the head of the
 * queue for ever and push real unsent writes out of it. Network failures, an
 * expired token and provider errors (5xx) are kept and tried again.
 */
export async function flushOutbox(token) {
  const list = readQueue();
  if (!list.length || !token) return 0;
  const failed = [];
  let sent = 0;
  for (const entry of list) {
    try {
      await sbCall(token, entry.op, entry.args);
      sent += 1;
    } catch (err) {
      if (worthRetrying(err)) failed.push(entry);
    }
  }
  writeQueue(failed);
  return sent;
}

const worthRetrying = (err) => {
  const status = Number(err?.status || 0);
  if (!status) return true; // the request never reached the server
  if (status === 401 || status === 408 || status === 429) return true;
  return status >= 500;
};
