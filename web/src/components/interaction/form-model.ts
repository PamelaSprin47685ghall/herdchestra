import { asString, isRecord } from "../../protocol/guards";
import type { AnyRecord } from "./shared";

type FormOption = { label: string; value: string };
export type FormField = {
  name: string;
  label: string;
  question: string;
  type: string;
  required: boolean;
  placeholder?: string;
  options: FormOption[];
  allowOther: boolean;
  multiple: boolean;
  min?: string;
  max?: string;
  minlength?: string;
  maxlength?: string;
  pattern?: string;
  value?: string | string[];
  hidden?: boolean;
};

export type FormValue = string | string[];

/** Shared field-constraint copy for both client and server validation paths. */
export const FORM_ERROR_COPY = {
  required: "请填写此项。",
  chooseAtLeastOne: "请至少选择一项。",
  otherRequired: "请填写“其他”内容。",
  number: "请输入数字。",
  email: "请输入合法的邮箱地址。",
  url: "请输入以 http:// 或 https:// 开头的地址。",
  listed: "请选择列表中的选项。",
  pattern: "格式不符合要求。",
  unknownField: "该项暂时无法识别，请刷新后重试。",
  fallback: "提交未通过校验，请检查填写内容后重试。",
} as const;

export function formatFormBoundError(
  kind: "min" | "max" | "minlength" | "maxlength",
  value: string,
): string {
  switch (kind) {
    case "min":
      return `请填写不小于 ${value} 的数值。`;
    case "max":
      return `请填写不大于 ${value} 的数值。`;
    case "minlength":
      return `请至少填写 ${value} 个字符。`;
    case "maxlength":
      return `请最多填写 ${value} 个字符。`;
  }
}

function normalizeField(raw: unknown): FormField | null {
  if (!isRecord(raw)) return null;
  const name = asString(raw.name);
  if (!name) return null;
  const rawOptions = Array.isArray(raw.options) ? raw.options : [];
  const options: FormOption[] = [];
  for (const entry of rawOptions) {
    if (!isRecord(entry)) continue;
    const value = asString(entry.value, asString(entry.label));
    if (!value) continue;
    options.push({ value, label: asString(entry.label, value) });
  }
  const value = Array.isArray(raw.value)
    ? raw.value.map(String)
    : typeof raw.value === "string"
      ? raw.value
      : undefined;
  return {
    name,
    label: asString(raw.label ?? raw.question, name),
    question: asString(raw.question ?? raw.label, name),
    type: asString(raw.type, "text"),
    required: raw.required === true,
    placeholder: asString(raw.placeholder) || undefined,
    options,
    allowOther: raw.allowOther === true,
    multiple: raw.multiple === true,
    min: asString(raw.min) || undefined,
    max: asString(raw.max) || undefined,
    minlength: asString(raw.minlength) || undefined,
    maxlength: asString(raw.maxlength) || undefined,
    pattern: asString(raw.pattern) || undefined,
    value,
    hidden: raw.hidden === true || raw.type === "hidden",
  };
}

export function normalizeForm(payload: AnyRecord): {
  contexts: unknown[];
  fields: FormField[];
  defaults: AnyRecord;
} {
  const form = isRecord(payload.form) ? payload.form : {};
  return {
    contexts: Array.isArray(form.contexts) ? form.contexts : [],
    fields: Array.isArray(form.fields)
      ? form.fields
          .map(normalizeField)
          .filter((field): field is FormField => field !== null)
      : [],
    defaults: isRecord(form.defaults) ? form.defaults : {},
  };
}

export function initialValues(
  fields: FormField[],
  defaults: AnyRecord,
): Record<string, FormValue> {
  const values: Record<string, FormValue> = {};
  for (const field of fields) {
    const fromDefaults = Object.prototype.hasOwnProperty.call(defaults, field.name)
      ? defaults[field.name]
      : undefined;
    const raw = fromDefaults ?? field.value;
    if (field.type === "checkbox" || (field.type === "select" && field.multiple)) {
      values[field.name] = Array.isArray(raw) ? raw.map(String) : raw ? [String(raw)] : [];
    } else {
      values[field.name] = Array.isArray(raw) ? String(raw[0] ?? "") : String(raw ?? "");
    }
  }
  return values;
}

export function fieldError(
  field: FormField,
  value: FormValue,
  other: string,
): string | undefined {
  if (field.hidden) return undefined;
  if (field.type === "radio") {
    if (value === "__other__") {
      if (!other.trim()) return FORM_ERROR_COPY.otherRequired;
      return undefined;
    }
    if (!value) return field.required ? FORM_ERROR_COPY.required : undefined;
    return undefined;
  }
  if (field.type === "checkbox") {
    const selected = Array.isArray(value) ? value : value ? [value] : [];
    if (!selected.length && !other.trim()) {
      return field.required ? FORM_ERROR_COPY.chooseAtLeastOne : undefined;
    }
    return undefined;
  }
  if (field.type === "select") {
    const selected = Array.isArray(value) ? value : value ? [value] : [];
    if (!selected.length) return field.required ? FORM_ERROR_COPY.required : undefined;
    return undefined;
  }
  const text = typeof value === "string" ? value : value.join(",");
  if (!text.trim()) return field.required ? FORM_ERROR_COPY.required : undefined;
  if (field.type === "number") {
    const number = Number(text);
    if (!Number.isFinite(number)) return FORM_ERROR_COPY.number;
    if (field.min !== undefined && number < Number(field.min)) {
      return formatFormBoundError("min", field.min);
    }
    if (field.max !== undefined && number > Number(field.max)) {
      return formatFormBoundError("max", field.max);
    }
  }
  if (field.type === "email" && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(text)) {
    return FORM_ERROR_COPY.email;
  }
  if (field.type === "url") {
    try {
      const url = new URL(text);
      if (url.protocol !== "http:" && url.protocol !== "https:") {
        return FORM_ERROR_COPY.url;
      }
    } catch {
      return FORM_ERROR_COPY.url;
    }
  }
  if (field.minlength && text.length < Number(field.minlength)) {
    return formatFormBoundError("minlength", field.minlength);
  }
  if (field.maxlength && text.length > Number(field.maxlength)) {
    return formatFormBoundError("maxlength", field.maxlength);
  }
  if (field.pattern) {
    try {
      if (!new RegExp(`^(?:${field.pattern})$`).test(text)) {
        return FORM_ERROR_COPY.pattern;
      }
    } catch {
      // An invalid pattern is ignored, exactly as omp does.
    }
  }
  return undefined;
}

/**
 * Translate an omp/server validation message into the same Chinese copy that
 * `fieldError` produces locally. Chinese server remarks pass through; unknown
 * English messages never leak into the form UI.
 */
export function translateFormServerError(
  message: string | undefined,
  field?: FormField,
): string | undefined {
  if (!message) return message;
  if (/[\u3400-\u9fff]/.test(message)) return message;
  const trimmed = message.trim();
  if (!trimmed) return undefined;
  if (/^required$/i.test(trimmed)) {
    return field?.type === "checkbox"
      ? FORM_ERROR_COPY.chooseAtLeastOne
      : FORM_ERROR_COPY.required;
  }
  const minimum = /^Minimum is\s+(.+)$/.exec(trimmed);
  if (minimum) return formatFormBoundError("min", minimum[1]);
  const maximum = /^Maximum is\s+(.+)$/.exec(trimmed);
  if (maximum) return formatFormBoundError("max", maximum[1]);
  const minLength = /^At least\s+(.+)\s+characters?$/i.exec(trimmed);
  if (minLength) return formatFormBoundError("minlength", minLength[1]);
  const maxLength = /^At most\s+(.+)\s+characters?$/i.exec(trimmed);
  if (maxLength) return formatFormBoundError("maxlength", maxLength[1]);
  if (/^Enter a number$/i.test(trimmed)) return FORM_ERROR_COPY.number;
  if (/^Enter a valid email$/i.test(trimmed)) return FORM_ERROR_COPY.email;
  if (/^Enter an? http\(s\) URL$/i.test(trimmed) || /^Enter a valid URL$/i.test(trimmed)) {
    return FORM_ERROR_COPY.url;
  }
  if (/^Does not match the pattern$/i.test(trimmed)) return FORM_ERROR_COPY.pattern;
  if (/^Choose a listed option$/i.test(trimmed)) return FORM_ERROR_COPY.listed;
  if (/^Unknown field$/i.test(trimmed)) return FORM_ERROR_COPY.unknownField;
  return FORM_ERROR_COPY.fallback;
}

export function serializeForm(
  fields: FormField[],
  values: Record<string, FormValue>,
  others: Record<string, string>,
): Record<string, unknown> {
  const data: Record<string, unknown> = {};
  for (const field of fields) {
    const value = values[field.name];
    const other = others[field.name]?.trim() ?? "";
    if (field.hidden) {
      const hidden = Array.isArray(value) ? value[0] : value;
      if (hidden !== undefined && hidden !== "") data[field.name] = hidden;
      continue;
    }
    if (field.type === "radio") {
      if (value === "__other__") {
        if (other) data[field.name] = other;
      } else if (typeof value === "string" && value) {
        data[field.name] = value;
      }
      continue;
    }
    if (field.type === "checkbox") {
      const selected = Array.isArray(value) ? [...value] : value ? [value] : [];
      if (other) selected.push(other);
      if (selected.length) data[field.name] = selected;
      continue;
    }
    if (field.type === "select") {
      if (field.multiple) {
        const selected = Array.isArray(value) ? value : value ? [value] : [];
        if (selected.length) data[field.name] = selected;
      } else if (typeof value === "string" && value) {
        data[field.name] = value;
      }
      continue;
    }
    if (typeof value === "string" && (value.trim() || field.required)) {
      data[field.name] = value;
    }
  }
  return data;
}
