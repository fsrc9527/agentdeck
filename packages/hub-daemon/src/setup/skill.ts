export const hubSkill = `---
name: agent-hub
description: Read and coordinate explicitly opened Agents in AgentDeck when shared context or delegated work would help the current task.
---
# AgentDeck collaboration

- Include available AgentDeck Agents when deciding how to divide useful work; delegation is optional.
- Call hub_list_agents to discover the currently opened instances and your collaboration role.
- As Master, use instances marked Worker for cross-agent tasks. A Worker can receive delegated tasks and cannot dispatch as Master.
- Read relevant conclusions with hub_get_snapshot or hub_search_context before requesting a full transcript.
- Prefer independent, scoped tasks with a clear expected result; handle simple work directly.
- Use hub_inspect_capabilities when choosing a model, effort or native execution mode.
- As Master, use your own instance_id for work in a separate conversation on the same Desktop. Choose spawn_tab or use resume_session with a session_id other than the conversation you are currently in. Use isolation="git_worktree" when independent sessions write to the same Git project.
- Reuse the returned session or task IDs for follow-ups; preserve the existing conversation when it remains relevant.
- Collect actual results with hub_wait_tasks, inspect tool details when needed, and verify the combined result.
- Let AgentDeck handle write approval and cancellation; keep work inside the assigned project scope.
- If AgentDeck is offline or an instance is closed, report that state and continue independent work.
`;
