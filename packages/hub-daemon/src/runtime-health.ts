/** A live PID may belong to another program after a crash or reboot. */
export async function isRunningHub(value: unknown) {
  if (!value || typeof value !== "object") return false;
  const previous = value as { pid?: unknown; url?: unknown };
  if (!Number.isSafeInteger(previous.pid) || Number(previous.pid) < 1 || typeof previous.url !== "string")
    return false;
  try {
    process.kill(Number(previous.pid), 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
  }
  try {
    const endpoint = new URL("/health", previous.url);
    if (endpoint.protocol !== "http:" || !["127.0.0.1", "[::1]"].includes(endpoint.hostname)) return false;
    const response = await fetch(endpoint, {
      signal: AbortSignal.timeout(800),
      redirect: "error",
      headers: { Connection: "close" },
    });
    if (response.status !== 200) return false;
    const health = await response.json();
    return health?.ok === true && health?.service === "agent-hub";
  } catch {
    return false;
  }
}
