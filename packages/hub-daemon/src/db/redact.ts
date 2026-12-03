import { redactPublicText } from "@agentdeck/protocol/node";

const secrets = new Set<string>();

export function registerSecret(value: string) {
  if (value.length >= 8) secrets.add(value);
}
export function forgetSecret(value: string) {
  secrets.delete(value);
}

export function redactText(value: string) {
  let text = value;
  for (const secret of secrets) text = text.replaceAll(secret, "[REDACTED]");
  return redactPublicText(text);
}

export function redact<T>(value: T): T {
  if (typeof value === "string") return redactText(value) as T;
  if (Array.isArray(value)) return value.map((item) => redact(item)) as T;
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        /^(?:api[_-]?key|auth[_-]?token|gateway[_-]?token|password|authorization)$/i.test(key)
          ? "[REDACTED]"
          : redact(item),
      ]),
    ) as T;
  }
  return value;
}
