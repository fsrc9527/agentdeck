import { createHash } from "node:crypto";
import type { NormalizedToolStep } from "./index.js";

export function redactPublicText(text: string) {
  return text
    .replace(
      /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/g,
      "[REDACTED PRIVATE KEY]",
    )
    .replace(/\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{12,}\b/g, "[REDACTED]")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer [REDACTED]")
    .replace(
      /((?:api[_-]?key|auth[_-]?token|gateway[_-]?token|secret|password)["']?\s*[:=]\s*["']?)[^\s,"'}]+/gi,
      "$1[REDACTED]",
    );
}

export function stepFingerprint(step: NormalizedToolStep) {
  return createHash("sha256")
    .update([step.toolName, step.kind, step.target ?? "", step.status, step.error ?? ""].join("\0"))
    .update("\0")
    .update(step.outputFull ?? step.outputPreview ?? "")
    .digest("hex");
}
