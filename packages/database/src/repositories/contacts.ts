import type { PoolClient } from "pg";

export interface ContactRow {
  id: string;
  tenant_id: string;
  primary_phone: string | null;
  primary_email: string | null;
  display_name: string | null;
  verified_attributes: Record<string, unknown>;
  created_at: Date;
  updated_at: Date;
}

export interface ChannelIdentityRow {
  id: string;
  tenant_id: string;
  connection_id: string;
  contact_id: string | null;
  provider_user_id: string;
  profile_data: Record<string, unknown>;
}

export interface ConversationRow {
  id: string;
  tenant_id: string;
  connection_id: string;
  channel_identity_id: string;
  provider_conversation_id: string;
  last_message_at: Date | null;
  status: string;
}

export interface MessageRow {
  id: string;
  tenant_id: string;
  conversation_id: string;
  sender_type: string;
  provider_message_id: string | null;
  direction: string;
  content_text: string | null;
  payload: Record<string, unknown>;
  sent_at: Date;
  created_at: Date;
}

export interface LeadRow {
  id: string;
  tenant_id: string;
  connection_id: string;
  channel_identity_id: string | null;
  form_id: string | null;
  provider_lead_id: string;
  lead_data: Record<string, unknown>;
  submitted_at: Date;
  created_at: Date;
}

/**
 * Anti-False-Merge Contact Resolution (ADR-004 & Spec Section 7.3):
 * ONLY searches by verified primary_phone or verified primary_email — NEVER by display_name!
 */
export async function findVerifiedContact(
  client: PoolClient,
  tenantId: string,
  verified: { phone?: string | null; email?: string | null },
): Promise<ContactRow | null> {
  if (verified.phone) {
    const res = await client.query<ContactRow>(
      `SELECT id, tenant_id, primary_phone, primary_email, display_name, verified_attributes, created_at, updated_at
       FROM contacts
       WHERE tenant_id = $1 AND primary_phone = $2
       LIMIT 1`,
      [tenantId, verified.phone],
    );
    if (res.rows[0]) {
      return res.rows[0];
    }
  }

  if (verified.email) {
    const res = await client.query<ContactRow>(
      `SELECT id, tenant_id, primary_phone, primary_email, display_name, verified_attributes, created_at, updated_at
       FROM contacts
       WHERE tenant_id = $1 AND lower(primary_email) = lower($2)
       LIMIT 1`,
      [tenantId, verified.email],
    );
    if (res.rows[0]) {
      return res.rows[0];
    }
  }

  return null;
}

export async function createContact(
  client: PoolClient,
  input: {
    tenantId: string;
    displayName?: string | null;
    primaryPhone?: string | null;
    primaryEmail?: string | null;
    verifiedAttributes?: Record<string, unknown>;
  },
): Promise<ContactRow> {
  const res = await client.query<ContactRow>(
    `INSERT INTO contacts (tenant_id, primary_phone, primary_email, display_name, verified_attributes)
     VALUES ($1, $2, $3, $4, $5::jsonb)
     RETURNING id, tenant_id, primary_phone, primary_email, display_name, verified_attributes, created_at, updated_at`,
    [
      input.tenantId,
      input.primaryPhone ?? null,
      input.primaryEmail ?? null,
      input.displayName ?? null,
      JSON.stringify(input.verifiedAttributes ?? {}),
    ],
  );
  return res.rows[0]!;
}

export async function findChannelIdentity(
  client: PoolClient,
  tenantId: string,
  connectionId: string,
  providerUserId: string,
): Promise<ChannelIdentityRow | null> {
  const res = await client.query<ChannelIdentityRow>(
    `SELECT id, tenant_id, connection_id, contact_id, provider_user_id, profile_data
     FROM channel_identities
     WHERE tenant_id = $1 AND connection_id = $2 AND provider_user_id = $3
     LIMIT 1`,
    [tenantId, connectionId, providerUserId],
  );
  return res.rows[0] ?? null;
}

export async function upsertChannelIdentity(
  client: PoolClient,
  input: {
    tenantId: string;
    connectionId: string;
    contactId: string | null;
    providerUserId: string;
    profileData?: Record<string, unknown>;
  },
): Promise<ChannelIdentityRow> {
  const res = await client.query<ChannelIdentityRow>(
    `INSERT INTO channel_identities (tenant_id, connection_id, contact_id, provider_user_id, profile_data)
     VALUES ($1, $2, $3, $4, $5::jsonb)
     ON CONFLICT (connection_id, provider_user_id)
     DO UPDATE SET
       contact_id = COALESCE(channel_identities.contact_id, EXCLUDED.contact_id),
       profile_data = channel_identities.profile_data || EXCLUDED.profile_data,
       updated_at = NOW()
     RETURNING id, tenant_id, connection_id, contact_id, provider_user_id, profile_data`,
    [
      input.tenantId,
      input.connectionId,
      input.contactId,
      input.providerUserId,
      JSON.stringify(input.profileData ?? {}),
    ],
  );
  return res.rows[0]!;
}

export async function upsertConversation(
  client: PoolClient,
  input: {
    tenantId: string;
    connectionId: string;
    channelIdentityId: string;
    providerConversationId: string;
    lastMessageAt: Date;
  },
): Promise<ConversationRow> {
  const res = await client.query<ConversationRow>(
    `INSERT INTO conversations (tenant_id, connection_id, channel_identity_id, provider_conversation_id, last_message_at)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (connection_id, provider_conversation_id)
     DO UPDATE SET
       last_message_at = GREATEST(COALESCE(conversations.last_message_at, EXCLUDED.last_message_at), EXCLUDED.last_message_at),
       updated_at = NOW()
     RETURNING id, tenant_id, connection_id, channel_identity_id, provider_conversation_id, last_message_at, status`,
    [
      input.tenantId,
      input.connectionId,
      input.channelIdentityId,
      input.providerConversationId,
      input.lastMessageAt,
    ],
  );
  return res.rows[0]!;
}

/**
 * Layer-2 Deduplication on messages via `uq_conversation_provider_msg`
 */
export async function insertMessageIdempotent(
  client: PoolClient,
  input: {
    tenantId: string;
    conversationId: string;
    senderType: "contact" | "business" | "system";
    providerMessageId: string | null;
    direction: "inbound" | "outbound";
    contentText: string | null;
    payload: Record<string, unknown>;
    sentAt: Date;
  },
): Promise<{ inserted: boolean; message: MessageRow | null }> {
  const res = await client.query<MessageRow>(
    `INSERT INTO messages (
       tenant_id, conversation_id, sender_type, provider_message_id,
       direction, content_text, payload, sent_at
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8)
     ON CONFLICT (conversation_id, provider_message_id) DO NOTHING
     RETURNING id, tenant_id, conversation_id, sender_type, provider_message_id,
               direction, content_text, payload, sent_at, created_at`,
    [
      input.tenantId,
      input.conversationId,
      input.senderType,
      input.providerMessageId,
      input.direction,
      input.contentText,
      JSON.stringify(input.payload),
      input.sentAt,
    ],
  );
  const row = res.rows[0] ?? null;
  return { inserted: row !== null, message: row };
}

export async function insertAttachments(
  client: PoolClient,
  tenantId: string,
  messageId: string,
  attachments: Array<{
    type: string;
    url: string;
    mime_type?: string;
    size_bytes?: number;
  }>,
): Promise<void> {
  for (const att of attachments) {
    await client.query(
      `INSERT INTO attachments (tenant_id, message_id, type, url, mime_type, size_bytes)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [tenantId, messageId, att.type, att.url, att.mime_type ?? null, att.size_bytes ?? null],
    );
  }
}

/**
 * Layer-2 Deduplication on leads via `uq_connection_provider_lead`
 */
export async function insertLeadIdempotent(
  client: PoolClient,
  input: {
    tenantId: string;
    connectionId: string;
    channelIdentityId: string | null;
    formId: string | null;
    providerLeadId: string;
    leadData: Record<string, unknown>;
    submittedAt: Date;
  },
): Promise<{ inserted: boolean; lead: LeadRow | null }> {
  const res = await client.query<LeadRow>(
    `INSERT INTO leads (
       tenant_id, connection_id, channel_identity_id, form_id,
       provider_lead_id, lead_data, submitted_at
     )
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)
     ON CONFLICT (connection_id, provider_lead_id) DO NOTHING
     RETURNING id, tenant_id, connection_id, channel_identity_id, form_id,
               provider_lead_id, lead_data, submitted_at, created_at`,
    [
      input.tenantId,
      input.connectionId,
      input.channelIdentityId,
      input.formId,
      input.providerLeadId,
      JSON.stringify(input.leadData),
      input.submittedAt,
    ],
  );
  const row = res.rows[0] ?? null;
  return { inserted: row !== null, lead: row };
}

export interface ContactWithIdentities {
  id: string;
  primary_phone: string | null;
  primary_email: string | null;
  display_name: string | null;
  identities: Array<{
    provider: string;
    provider_user_id: string;
    connection_id: string;
  }>;
}

export async function listContactsWithIdentities(
  client: PoolClient,
  tenantId: string,
  options: { cursor?: string; limit: number },
): Promise<ContactWithIdentities[]> {
  const contactsRes = options.cursor
    ? await client.query<ContactRow>(
        `SELECT id, tenant_id, primary_phone, primary_email, display_name, verified_attributes, created_at, updated_at
         FROM contacts
         WHERE tenant_id = $1 AND id > $2::uuid
         ORDER BY id ASC
         LIMIT $3`,
        [tenantId, options.cursor, options.limit],
      )
    : await client.query<ContactRow>(
        `SELECT id, tenant_id, primary_phone, primary_email, display_name, verified_attributes, created_at, updated_at
         FROM contacts
         WHERE tenant_id = $1
         ORDER BY id ASC
         LIMIT $2`,
        [tenantId, options.limit],
      );

  if (contactsRes.rows.length === 0) {
    return [];
  }

  const contactIds = contactsRes.rows.map((c) => c.id);
  const identitiesRes = await client.query<{
    contact_id: string;
    provider: string;
    provider_user_id: string;
    connection_id: string;
  }>(
    `SELECT ci.contact_id, c.provider, ci.provider_user_id, ci.connection_id
     FROM channel_identities ci
     JOIN connections c ON c.id = ci.connection_id AND c.tenant_id = ci.tenant_id
     WHERE ci.tenant_id = $1 AND ci.contact_id = ANY($2::uuid[])`,
    [tenantId, contactIds],
  );

  const byContact = new Map<
    string,
    Array<{ provider: string; provider_user_id: string; connection_id: string }>
  >();
  for (const row of identitiesRes.rows) {
    const list = byContact.get(row.contact_id) ?? [];
    list.push({
      provider: row.provider,
      provider_user_id: row.provider_user_id,
      connection_id: row.connection_id,
    });
    byContact.set(row.contact_id, list);
  }

  return contactsRes.rows.map((c) => ({
    id: c.id,
    primary_phone: c.primary_phone,
    primary_email: c.primary_email,
    display_name: c.display_name,
    identities: byContact.get(c.id) ?? [],
  }));
}

export async function listConversationMessages(
  client: PoolClient,
  tenantId: string,
  conversationId: string,
  options: { cursor?: string; limit: number },
): Promise<
  Array<
    MessageRow & {
      attachments: Array<{
        id: string;
        type: string;
        url: string;
        mime_type: string | null;
        size_bytes: number | null;
      }>;
    }
  >
> {
  const msgRes = options.cursor
    ? await client.query<MessageRow>(
        `SELECT id, tenant_id, conversation_id, sender_type, provider_message_id,
                direction, content_text, payload, sent_at, created_at
         FROM messages
         WHERE tenant_id = $1 AND conversation_id = $2 AND id > $3::uuid
         ORDER BY sent_at ASC, id ASC
         LIMIT $4`,
        [tenantId, conversationId, options.cursor, options.limit],
      )
    : await client.query<MessageRow>(
        `SELECT id, tenant_id, conversation_id, sender_type, provider_message_id,
                direction, content_text, payload, sent_at, created_at
         FROM messages
         WHERE tenant_id = $1 AND conversation_id = $2
         ORDER BY sent_at ASC, id ASC
         LIMIT $3`,
        [tenantId, conversationId, options.limit],
      );

  if (msgRes.rows.length === 0) {
    return [];
  }

  const msgIds = msgRes.rows.map((m) => m.id);
  const attRes = await client.query<{
    id: string;
    message_id: string;
    type: string;
    url: string;
    mime_type: string | null;
    size_bytes: string | null;
  }>(
    `SELECT id, message_id, type, url, mime_type, size_bytes
     FROM attachments
     WHERE tenant_id = $1 AND message_id = ANY($2::uuid[])`,
    [tenantId, msgIds],
  );

  const byMsg = new Map<
    string,
    Array<{
      id: string;
      type: string;
      url: string;
      mime_type: string | null;
      size_bytes: number | null;
    }>
  >();
  for (const att of attRes.rows) {
    const list = byMsg.get(att.message_id) ?? [];
    list.push({
      id: att.id,
      type: att.type,
      url: att.url,
      mime_type: att.mime_type,
      size_bytes: att.size_bytes !== null ? Number(att.size_bytes) : null,
    });
    byMsg.set(att.message_id, list);
  }

  return msgRes.rows.map((m) => ({
    ...m,
    attachments: byMsg.get(m.id) ?? [],
  }));
}
