# Acme conversations

How the Acme support team handles customer conversations in Chatwoot (account 1).

- Every reply to a customer is a public outgoing message (`message_type` "outgoing", `private` false) and ends with the sign-off " — Acme Support".
- To escalate a conversation, assign it to Olivia Admin, the support lead (`assignee_id` 1).
- To close a conversation, set its status to "resolved".
