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
  if (a.id === b.id) return true;
  // The host reports the current model with a flattened id while the catalog
  // keeps the full id (`kw92/deepseek-…` vs `kw92/mistral/deepseek-…`). They
  // are the same model; treating them as different lets a one-model snapshot
  // clobber the full catalog and lose every nickname.
  const aTail = a.id.split("/").filter(Boolean).pop() ?? a.id;
  const bTail = b.id.split("/").filter(Boolean).pop() ?? b.id;
  return Boolean(a.id && b.id && aTail === bTail);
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
): ModelRef[] {
  if (!Array.isArray(next) || next.length === 0) return previous;
  const normalized = normalizeModels(next);
  if (normalized.length === 0) return previous;
  // Some snapshot paths synthesize a one-element list from the selected
  // model. A strict subset of the known list is not a real capability
  // update; keep the full list so the controls do not lose choices.
  if (
    normalized.length < previous.length &&
    normalized.every((entry) =>
      previous.some((known) => sameModel(entry, known)),
    )
  ) {
    return previous;
  }
  if (
    normalized.length === previous.length &&
    normalized.every((entry, index) => sameModel(entry, previous[index]))
  ) {
    return previous;
  }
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
