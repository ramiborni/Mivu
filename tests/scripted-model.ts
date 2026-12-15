/** A loopback Chat Completions endpoint whose replies are produced by a test script. */
export type Turn = { system: string; question: string; toolResults: any[]; payload: any; headers: Headers };
/** Calls may carry text alongside them, such as the "Skills used:" line sent with a proposed write. */
export type Reply = { calls: { name: string; args: Record<string, unknown> | string }[]; text?: string } | { answer: string };

/** `reply` may be async, for a script that changes something (such as promoting a skill) between two model turns. */
export function startScriptedModel(reply: (turn: Turn) => Reply | Response | Promise<Reply | Response>) {
  const requests: any[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      if (new URL(request.url).pathname !== "/v1/chat/completions" || request.method !== "POST") {
        return new Response(null, { status: 404 });
      }
      const payload: any = await request.json();
      requests.push(payload);
      const messages: any[] = payload.messages;
      const turn: Turn = {
        system: messages[0].content,
        question: messages.find((message) => message.role === "user").content,
        toolResults: messages.filter((message) => message.role === "tool").map((message) => {
          try { return JSON.parse(message.content); } catch { return message.content; }
        }),
        payload, headers: request.headers,
      };
      const result = await reply(turn);
      if (result instanceof Response) return result;
      const message = "answer" in result ? { content: result.answer } : {
        content: result.text ?? null,
        tool_calls: result.calls.map((call, index) => ({
          id: "call-" + requests.length + "-" + index, type: "function",
          function: { name: call.name, arguments: typeof call.args === "string" ? call.args : JSON.stringify(call.args) },
        })),
      };
      return Response.json({ choices: [{ message }], usage: { prompt_tokens: 100, completion_tokens: 20 } });
    },
  });
  return { url: server.url.origin + "/v1", requests, stop: () => server.stop(true) };
}

/** The "Skills used:" line naming the offered skill whose text includes `marker`, or "none" (#58). */
export function skillsLine(system: string, marker: string) {
  const skill = (system.split("Approved workspace skills")[1] ?? "").split(/^## /m).slice(1)
    .find((section) => section.includes(marker))?.split("\n")[0];
  return "Skills used: " + (skill ?? "none");
}

/**
 * A deterministic order agent: it looks up the order named in the question, then answers with the
 * workspace's wording. Skills change the wording the way a real model would follow them.
 */
export function orderAgent(turn: Turn): Reply {
  const orderId = turn.question.match(/ord-\d+/)?.[0] ?? "ord-unknown";
  const workspace = turn.system.match(/Workspace: (\S+)/)?.[1];
  if (!turn.toolResults.length) {
    return { calls: [{ name: "getOrderStatus", args: { ...(workspace ? { workspaceId: workspace } : {}), orderId } }] };
  }
  const result = turn.toolResults[0];
  if (result?.error) return { answer: "I can't access order " + orderId + "." };
  const skills = turn.system.split("Approved workspace skills")[1] ?? "";
  const custom = skills.match(/For processing orders use ([^.]+)\./)?.[1];
  const label = skills.includes("Label every order") ? "awaiting dispatch"
    : result.status !== "processing" ? result.status
    : custom ?? (skills.includes("awaiting dispatch") ? "awaiting dispatch" : result.status);
  // Report the skill this answer followed, the way Mivu asks a model to (#58): the one whose rule set the label.
  const followed = result.status === "processing" && label !== result.status
    ? skills.split(/^## /m).slice(1).find((section) => section.includes(label))?.split("\n")[0] : undefined;
  return { answer: "Order " + orderId + " is " + label + "." + (followed ? "\nSkills used: " + followed : "") };
}
