import { USE_FIREBASE, DATA_SOURCE } from "./config.js";

const LS_OUTBOX = "vetscan360.outbox";
const MAX_OUTBOX = 40;

export const supabasePrimary = () => Boolean(USE_FIREBASE) && DATA_SOURCE === "supabase";

class RemoteError extends Error {
  constructor(status, reason) {
    super(`Supabase answered ${status} (${reason})`);
    this.status = status;
    this.reason = reason;
  }
}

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
  catch {}
};

export function queueOp(op, args = {}) {
  const list = readQueue().filter((entry) => !(entry.op === op && entry.key === (args.id || args.pet?.id || args.report?.id)));
  list.push({ op, args, key: args.id || args.pet?.id || args.report?.id || "", at: Date.now() });
  writeQueue(list);
}

export const pendingOps = () => readQueue().length;

export async function flushOutbox(token) {
  const list = readQueue();
  if (!list.length || !token) return 0;
  const failed = [];
  let sent = 0;
  for (const entry of list) {
    try {
      await sbCall(token, entry.op, entry.args);
      sent += 1;
    } catch {
      failed.push(entry);
    }
  }
  writeQueue(failed);
  return sent;
}