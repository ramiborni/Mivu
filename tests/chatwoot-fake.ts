/**
 * A loopback stand-in for the parts of Chatwoot the demo uses: the platform API (accounts, users, account users,
 * user tokens) and the account API (inboxes, inbox members, contacts, conversations, messages, status, assignment).
 * Like Chatwoot, it numbers records from 1, gives conversations a display ID per account, lets only administrators
 * manage inboxes, and shows an agent only the conversations of inboxes they belong to (401 otherwise).
 */
type User = { id: number; name: string; email: string; token: string };
type Conversation = { id: number; display_id: number; account_id: number; inbox_id: number; status: string; assignee_id: number | null; contact_id: number; messages: { content: string; message_type: number; private: boolean; sender_id: number | null }[] };

export function startFakeChatwoot(platformToken: string) {
  const accounts: { id: number; name: string }[] = [];
  const users: User[] = [];
  const roles = new Map<string, string>(); // `${account}:${user}` -> role
  const inboxes: { id: number; account_id: number; name: string; members: number[] }[] = [];
  const contacts: { id: number; account_id: number; name: string; email: string; source_id: string }[] = [];
  const conversations: Conversation[] = [];
  const requests: string[] = [];
  let tokens = 0;

  const json = (body: unknown, status = 200) => Response.json(body, { status });
  const unauthorized = () => json({ error: "You are not authorized to do this action" }, 401);

  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const path = url.pathname;
      const header = request.headers.get("api_access_token") ?? request.headers.get("authorization")?.replace(/^Bearer /, "");
      const body: any = request.method === "GET" ? null : await request.json().catch(() => null);
      requests.push(`${request.method} ${path}`);
      if (path === "/api") return json({ version: "fake", queue_services: "ok", data_services: "ok" });

      if (path.startsWith("/platform/api/v1/")) {
        if (header !== platformToken) return unauthorized();
        if (request.method === "POST" && path === "/platform/api/v1/accounts") {
          const account = { id: accounts.length + 1, name: body.name };
          accounts.push(account);
          return json(account);
        }
        if (request.method === "POST" && path === "/platform/api/v1/users") {
          if (!/[A-Z]/.test(body.password) || !/[a-z]/.test(body.password) || !/\d/.test(body.password) || !/[^\w]/.test(body.password)) {
            return json({ message: "Password must contain uppercase, lowercase, number and special character" }, 422);
          }
          if (users.some((user) => user.email === body.email)) return json({ message: "Email has already been taken" }, 422);
          const user = { id: users.length + 1, name: body.name, email: body.email, token: "user-token-" + ++tokens };
          users.push(user);
          return json({ id: user.id, name: user.name, email: user.email, access_token: user.token, confirmed: true });
        }
        const link = path.match(/^\/platform\/api\/v1\/accounts\/(\d+)\/account_users$/);
        if (request.method === "POST" && link) {
          if (!accounts.some((account) => account.id === Number(link[1])) || !users.some((user) => user.id === body.user_id)
            || !["agent", "administrator"].includes(body.role)) return json({ message: "invalid" }, 422);
          roles.set(link[1] + ":" + body.user_id, body.role);
          return json({ account_id: Number(link[1]), user_id: body.user_id, role: body.role });
        }
        const mint = path.match(/^\/platform\/api\/v1\/users\/(\d+)\/token$/);
        if (request.method === "POST" && mint) {
          const user = users.find((entry) => entry.id === Number(mint[1]));
          if (!user) return json({ error: "not found" }, 404);
          return json({ access_token: user.token, expiry: null, user: { id: user.id, name: user.name } });
        }
        return json({ error: "not found" }, 404);
      }

      const scoped = path.match(/^\/api\/v1\/accounts\/(\d+)\/(.*)$/);
      if (!scoped) return json({ error: "not found" }, 404);
      const accountId = Number(scoped[1]);
      const rest = scoped[2];
      const user = users.find((entry) => entry.token === header);
      const role = user && roles.get(accountId + ":" + user.id);
      if (!user || !role) return unauthorized();
      const admin = role === "administrator";
      const sees = (conversation: Conversation) => admin
        || inboxes.find((inbox) => inbox.id === conversation.inbox_id)?.members.includes(user.id);
      const find = (displayId: string) => conversations.find((entry) => entry.account_id === accountId && entry.display_id === Number(displayId));

      if (request.method === "POST" && rest === "inboxes") {
        if (!admin) return unauthorized();
        if (body?.channel?.type !== "api") return json({ message: "unsupported channel" }, 422);
        const inbox = { id: inboxes.length + 1, account_id: accountId, name: body.name, members: [] as number[] };
        inboxes.push(inbox);
        return json({ id: inbox.id, name: inbox.name, channel_type: "Channel::Api", inbox_identifier: "inbox-" + inbox.id });
      }
      if (request.method === "POST" && rest === "inbox_members") {
        if (!admin) return unauthorized();
        const inbox = inboxes.find((entry) => entry.id === body.inbox_id && entry.account_id === accountId);
        if (!inbox) return json({ error: "not found" }, 404);
        inbox.members = body.user_ids;
        return json({ payload: inbox.members.map((id) => ({ id })) });
      }
      if (request.method === "POST" && rest === "contacts") {
        if (!inboxes.some((inbox) => inbox.id === body.inbox_id && inbox.account_id === accountId)) return json({ message: "inbox" }, 422);
        const contact = { id: contacts.length + 1, account_id: accountId, name: body.name, email: body.email, source_id: crypto.randomUUID() };
        contacts.push(contact);
        return json({ payload: { contact: { id: contact.id, name: contact.name, email: body.email },
          contact_inbox: { inbox: { id: body.inbox_id }, source_id: contact.source_id } } });
      }
      if (request.method === "POST" && rest === "conversations") {
        const contact = contacts.find((entry) => entry.source_id === body.source_id && entry.account_id === accountId);
        const inbox = inboxes.find((entry) => entry.id === body.inbox_id);
        if (!contact || !inbox || contact.id !== body.contact_id) return json({ message: "source_id is invalid" }, 422);
        const display = conversations.filter((entry) => entry.account_id === accountId).length + 1;
        const conversation: Conversation = { id: conversations.length + 1, display_id: display, account_id: accountId, inbox_id: inbox.id,
          // Chatwoot assigns a conversation an agent creates to that agent.
          status: "open", assignee_id: user.id, contact_id: contact.id, messages: body.message ? [{ content: body.message.content, message_type: 0, private: false, sender_id: null }] : [] };
        conversations.push(conversation);
        return json({ id: display, account_id: accountId, inbox_id: inbox.id });
      }
      if (request.method === "GET" && rest === "conversations") {
        const page = Number(url.searchParams.get("page") ?? "1");
        const visible = conversations.filter((entry) => entry.account_id === accountId && sees(entry));
        return json({ data: { meta: { all_count: visible.length },
          payload: visible.slice((page - 1) * 25, page * 25).map(({ messages, display_id, contact_id: _contact, ...entry }) => ({ ...entry, id: display_id })) } });
      }
      const one = rest.match(/^conversations\/(\d+)(?:\/(messages|toggle_status|assignments))?$/);
      if (one) {
        const conversation = find(one[1]);
        if (!conversation) return json({ error: "not found" }, 404);
        if (!sees(conversation)) return unauthorized();
        if (request.method === "GET" && !one[2]) {
          const { messages, display_id, contact_id, ...entry } = conversation;
          // Like Chatwoot, the details carry the customer as meta.sender.
          const contact = contacts.find((item) => item.id === contact_id)!;
          const assignee = users.find((item) => item.id === entry.assignee_id);
          return json({ ...entry, id: display_id, messages, meta: { sender: { id: contact.id, name: contact.name, email: contact.email },
            assignee: assignee ? { id: assignee.id, name: assignee.name, email: assignee.email } : null } });
        }
        if (request.method === "GET" && one[2] === "messages") return json({ payload: conversation.messages });
        if (request.method === "POST" && one[2] === "messages") {
          if (typeof body?.content !== "string") return json({ message: "content" }, 422);
          const message = { content: body.content, message_type: body.message_type === "incoming" ? 0 : 1, private: body.private === true, sender_id: user.id };
          conversation.messages.push(message);
          return json({ id: conversation.messages.length, ...message });
        }
        if (request.method === "POST" && one[2] === "toggle_status") {
          if (!["open", "resolved", "pending", "snoozed"].includes(body?.status)) return json({ message: "status" }, 422);
          conversation.status = body.status;
          return json({ payload: { success: true, current_status: conversation.status, conversation_id: conversation.display_id } });
        }
        if (request.method === "POST" && one[2] === "assignments") {
          conversation.assignee_id = body.assignee_id ?? null;
          return json({ id: conversation.assignee_id });
        }
      }
      return json({ error: "not found" }, 404);
    },
  });
  return {
    url: server.url.origin, requests, accounts, users, roles, inboxes, conversations,
    stop: () => server.stop(true),
  };
}
