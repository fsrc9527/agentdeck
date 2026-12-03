import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { join } from "node:path";

let turn = 0,
  current;
const threadId = "fixture-thread",
  send = (value) => process.stdout.write(JSON.stringify(value) + "\n");
const notify = (method, params) => send({ method, params: { threadId, ...params } });
const input = createInterface({ input: process.stdin });
input.on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  appendFileSync(join(process.cwd(), "rpc.jsonl"), JSON.stringify({ pid: process.pid, method }) + "\n");
  const result = (value) => send({ id, result: value });
  if (method === "initialize") result({});
  else if (method === "thread/start" || method === "thread/resume") {
    notify("item/agentMessage/delta", { delta: "REPLAY_MUST_SKIP" });
    result({ thread: { id: threadId }, model: params.model });
  } else if (method === "turn/start") {
    current = `turn-${++turn}`;
    result({ turn: { id: current } });
    notify("turn/started", { turn: { id: current } });
    notify("item/agentMessage/delta", { threadId: "foreign-thread", delta: "FOREIGN_MUST_SKIP" });
    const text = params.input.map((item) => item.text).join("");
    notify("item/agentMessage/delta", {
      delta: text === "SLOW" ? "STARTED" : `pid=${process.pid}; model=${params.model}; ${text}`,
    });
    if (text !== "SLOW") notify("turn/completed", { turn: { id: current, status: "completed" } });
  } else if (method === "turn/interrupt") {
    result({});
    notify("turn/completed", { turn: { id: current, status: "interrupted" } });
  } else if (id !== undefined) send({ id, error: { code: -32601, message: "Unsupported fixture method" } });
});
