"use client";

import type { EventName } from "@/lib/events";

/**
 * Anonymous analytics session: a random id that expires after 30 minutes of
 * inactivity (the usual web-analytics definition), so a return visit the next
 * day is a new session instead of being merged into the old one. No personal
 * data is stored. Falls back to memory if storage is blocked.
 */

const KEY = "pp_session";
export const SESSION_IDLE_MS = 30 * 60 * 1000;
let memory: { id: string; last: number } | null = null;

function randomId(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) return crypto.randomUUID().replace(/-/g, "");
  return Math.random().toString(36).slice(2) + Date.now().toString(36);
}

export function resolveSession(
  stored: string | null,
  now: number,
  newId: () => string = randomId,
): { id: string; last: number } {
  try {
    const s = stored ? (JSON.parse(stored) as { id?: unknown; last?: unknown }) : null;
    if (
      s &&
      typeof s.id === "string" &&
      /^[a-zA-Z0-9_-]{8,64}$/.test(s.id) &&
      typeof s.last === "number" &&
      now - s.last < SESSION_IDLE_MS &&
      now >= s.last
    ) {
      return { id: s.id, last: now };
    }
  } catch {
    // fall through to a new session
  }
  return { id: newId(), last: now };
}

export function getSessionId(): string {
  const now = Date.now();
  try {
    const next = resolveSession(window.localStorage.getItem(KEY), now);
    window.localStorage.setItem(KEY, JSON.stringify(next));
    memory = next;
    return next.id;
  } catch {
    memory = memory && now - memory.last < SESSION_IDLE_MS ? { ...memory, last: now } : { id: randomId(), last: now };
    return memory.id;
  }
}

export type EventProps = Record<string, string | number | boolean | null | string[]>;

/** Fire-and-forget event. Never throws; analytics must not break the product. */
export async function track(name: EventName, props?: EventProps): Promise<void> {
  try {
    await fetch("/api/events", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, sessionId: getSessionId(), props: props ?? {} }),
      keepalive: true,
    });
  } catch {
    // ignore
  }
}
