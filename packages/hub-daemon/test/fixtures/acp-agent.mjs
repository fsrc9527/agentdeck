import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const log = process.argv[2],
  sessionId = "fixture-native-session";
let model = "fixture/first",
  effort = "low",
  pending,
  active = false;
if (process.env.FIXTURE_STUBBORN_STOP === "true") setInterval(() => {}, 1000);
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
const notify = (text, id = sessionId) =>
  send({
    method: "session/update",
    params: {
      sessionId: id,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
    },
  });
const options = () => [
  {
    id: "model",
    name: "Model",
    type: "select",
    currentValue: model,
    options: ["fixture/first", "fixture/second"].map((value) => ({ value, name: value })),
  },
  {
    id: "effort",
    name: "Effort",
    type: "select",
    currentValue: effort,
    options: ["low", "high"].map((value) => ({ value, name: value })),
  },
];
const input = createInterface({ input: process.stdin });
input.on("close", () => {
  process.exitCode = 0;
});
input.on("line", (line) => {
  const message = JSON.parse(line),
    { id, method, params } = message;
  appendFileSync(log, JSON.stringify({ pid: process.pid, method, edit: process.env.FIXTURE_EDIT }) + "\n");
  const result = (value) => send({ id, result: value });
  if (process.env.FIXTURE_STUBBORN_STOP === "true" && ["session/cancel", "session/close"].includes(method))
    return;
  if (method === "initialize")
    result({
      protocolVersion: 1,
      agentInfo: { name: "fixture", version: "1" },
      agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, close: {} } },
    });
  else if (["session/new", "session/resume", "session/load"].includes(method)) {
    if (active && process.env.FIXTURE_STRICT_SESSION === "true") {
      send({ id, error: { code: -32602, message: "session is already active" } });
      return;
    }
    active = true;
    if (method !== "session/new") notify("REPLAY_MUST_SKIP");
    result({ sessionId, configOptions: options() });
  } else if (method === "session/set_config_option") {
    if (params.configId === "model") model = params.value;
    if (params.configId === "effort") effort = params.value;
    result({ configOptions: options() });
  } else if (method === "session/prompt") {
    const text = params.prompt.map((item) => item.text).join("");
    notify("FOREIGN_SESSION_MUST_SKIP", "unrelated-session");
    if (text === "SLOW") {
      pending = id;
      notify("STARTED");
    } else {
      notify(`pid=${process.pid}; edit=${process.env.FIXTURE_EDIT}; ${text}`);
      result({ stopReason: "end_turn" });
    }
  } else if (method === "session/cancel") {
    if (pending !== undefined) {
      send({ id: pending, result: { stopReason: "cancelled" } });
      pending = undefined;
    }
  } else if (method === "session/close") {
    active = false;
    result({});
  } else if (id !== undefined)
    send({ id, error: { code: -32601, message: "Fixture method is unsupported." } });
});
