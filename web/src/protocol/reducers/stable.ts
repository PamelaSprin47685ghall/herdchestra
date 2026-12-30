import type { MetaState, ModelRef, SessionModeState } from "../types";
import { isRecord } from "../guards";
import {
  normalizeModel,
  normalizeModels,
  normalizeModes,
} from "./normalize";

export function sameModel(
  a: ModelRef | null | undefined,
  b: ModelRef | null | undefined,
): boolean {
  if (!a || !b || a.provider !== b.provider) return false;
  // Two distinct IDs may share a basename, even under the same provider.
  return a.id === b.id;
}

function sameStringArray(
  a: readonly string[] | undefined,
  b: readonly string[] | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  return a.every((value, index) => value === b[index]);
}

type ModesRecord = SessionModeState | Record<string, unknown>;

function sameJsonValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((item, index) => sameJsonValue(item, b[index]))
    );
  }
  const aObj = a as Record<string, unknown>;
  const bObj = b as Record<string, unknown>;
  const keys = Object.keys(aObj);
  if (keys.length !== Object.keys(bObj).length) return false;
  return keys.every((key) => sameJsonValue(aObj[key], bObj[key]));
}

function sameModes(
  a: ModesRecord | undefined,
  b: ModesRecord | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return sameJsonValue(a, b);
}

// A snapshot or meta.update may omit capabilities that the host has not
// re-sent yet. Empty values must never erase the last known good selection,
// and equal values must keep their reference so message-only frames cannot
// re-render the model and thinking controls.
export function stableModels(
  next: ModelRef[] | undefined,
  previous: ModelRef[],
  authoritative = false,
): ModelRef[] {
  if (!Array.isArray(next) || next === previous) return previous;
  const normalized = normalizeModels(next);
  // Legacy hosts may send a partial snapshot containing the current model
  // alone. Only a live catalog can explicitly withdraw available choices.
  if (!authoritative && normalized.length < previous.length) {
    const known = new Set(previous.map(model => model.provider + "/" + model.id));
    if (normalized.every(model => known.has(model.provider + "/" + model.id))) return previous;
  }
  if (
    normalized.length === previous.length &&
    normalized.every((entry, index) => {
      const old = previous[index];
      return sameModel(entry, old) && entry.name === old.name &&
        entry.displayName === old.displayName && entry.label === old.label &&
        sameJsonValue(entry.predictionEfforts, old.predictionEfforts);
    })
  ) return previous;
  return normalized;
}

export function stableModel(
  next: ModelRef | null | undefined,
  previous: ModelRef | null,
): ModelRef | null {
  const normalized = normalizeModel(next);
  if (!normalized) return previous;
  return sameModel(normalized, previous) ? previous : normalized;
}

export function stableText(
  next: string | null | undefined,
  previous: string | null | undefined,
): string | null {
  const fallback = previous ?? null;
  if (next === null) return null;
  if (typeof next !== "string" || next.trim().length === 0) return fallback;
  return next === fallback ? fallback : next;
}

export function stableStringArray(
  next: string[] | undefined,
  previous: string[] | undefined,
): string[] {
  const before = previous ?? [];
  if (!Array.isArray(next)) return before;
  const normalized = next.map(String);
  if (normalized.length === 0) {
    return before.length === 0 ? before : [];
  }
  return sameStringArray(normalized, before) ? before : normalized;
}

export function stableModes(
  next: ModesRecord | null | undefined,
  previous: ModesRecord | null | undefined,
): ModesRecord {
  const prev = previous ?? {};
  if (!isRecord(next)) return prev;
  const normalized = normalizeModes(next);
  if (Object.keys(normalized).length === 0) return prev;
  return sameModes(normalized, prev) ? prev : normalized;
}

function sameMetaKeys(a: MetaState, b: MetaState): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const key of keys) {
    if (!Object.is(a[key], b[key])) return false;
  }
  return true;
}

export function stableMeta(
  next: MetaState | undefined,
  previous: MetaState,
): MetaState {
  if (!next) return previous;
  const merged: MetaState = {
    ...previous,
    ...next,
    model: stableModel(next.model, previous.model ?? null),
    thinkingLevel: stableText(next.thinkingLevel, previous.thinkingLevel),
    thinkingLevels: stableStringArray(
      next.thinkingLevels,
      previous.thinkingLevels,
    ),
    modes: stableModes(next.modes, previous.modes),
  };
  return sameMetaKeys(merged, previous) ? previous : merged;
}
