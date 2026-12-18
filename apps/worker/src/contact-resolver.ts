import {
  createContact,
  findChannelIdentity,
  findVerifiedContact,
  upsertChannelIdentity,
  type ChannelIdentityRow,
  type PoolClient,
} from "@connector-platform/database";

export interface ContactResolutionInput {
  tenantId: string;
  connectionId: string;
  providerUserId: string;
  displayName?: string | null;
  /**
   * ONLY pass verified phone/email from trusted sources (e.g., OTP-verified Lead or explicit user consent).
   * NEVER pass unverified profile guesses.
   */
  verifiedPhone?: string | null;
  verifiedEmail?: string | null;
  profileData?: Record<string, unknown>;
}

export interface ContactResolutionResult {
  channelIdentity: ChannelIdentityRow;
  contactId: string;
  mergedWithExistingContact: boolean;
}

/**
 * Anti-False-Merge Contact Resolution Engine (ADR-004, Spec Section 7.3, SCN-04):
 * - NEVER merges contacts based on `display_name`.
 * - Reuses existing channel_identity if `(connection_id, provider_user_id)` matches.
 * - Only links to an existing contact when verified `primary_phone` or verified `primary_email` matches.
 * - Otherwise creates an isolated new contact record.
 */
export async function resolveContactAntiFalseMerge(
  client: PoolClient,
  input: ContactResolutionInput,
): Promise<ContactResolutionResult> {
  const existingIdentity = await findChannelIdentity(
    client,
    input.tenantId,
    input.connectionId,
    input.providerUserId,
  );

  if (existingIdentity && existingIdentity.contact_id) {
    const updated = await upsertChannelIdentity(client, {
      tenantId: input.tenantId,
      connectionId: input.connectionId,
      contactId: existingIdentity.contact_id,
      providerUserId: input.providerUserId,
      profileData: input.profileData ?? {},
    });
    return {
      channelIdentity: updated,
      contactId: existingIdentity.contact_id,
      mergedWithExistingContact: false,
    };
  }

  // Strictly match ONLY on verified phone or verified email — NEVER on display_name
  const matchedContact = await findVerifiedContact(client, input.tenantId, {
    phone: input.verifiedPhone,
    email: input.verifiedEmail,
  });

  const contact =
    matchedContact ??
    (await createContact(client, {
      tenantId: input.tenantId,
      displayName: input.displayName ?? null,
      primaryPhone: input.verifiedPhone ?? null,
      primaryEmail: input.verifiedEmail ?? null,
      verifiedAttributes: {
        ...(input.verifiedPhone ? { phone_verified: true } : {}),
        ...(input.verifiedEmail ? { email_verified: true } : {}),
      },
    }));

  const identity = await upsertChannelIdentity(client, {
    tenantId: input.tenantId,
    connectionId: input.connectionId,
    contactId: contact.id,
    providerUserId: input.providerUserId,
    profileData: {
      ...(input.displayName ? { display_name: input.displayName } : {}),
      ...(input.profileData ?? {}),
    },
  });

  return {
    channelIdentity: identity,
    contactId: contact.id,
    mergedWithExistingContact: matchedContact !== null,
  };
}
