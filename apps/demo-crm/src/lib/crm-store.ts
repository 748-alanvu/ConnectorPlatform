import { createHmac, timingSafeEqual } from "node:crypto";

export interface DemoCrmMessageItem {
  event_id: string;
  delivery_id: string | null;
  provider: string;
  event_type: string;
  occurred_at: string;
  received_at: string;
  contact_id: string | null;
  conversation_id: string | null;
  connection_id: string | null;
  sender_name: string | null;
  text: string;
  source_type: string;
  raw_event: Record<string, unknown>;
}

export interface DemoCrmLeadItem {
  event_id: string;
  delivery_id: string | null;
  provider: string;
  event_type: string;
  occurred_at: string;
  received_at: string;
  contact_id: string | null;
  display_name: string;
  phone_number: string | null;
  email: string | null;
  interested_product: string | null;
  source_type: string;
  captured_by: string | null;
  captured_at: string | null;
  confirmed_at: string | null;
  raw_event: Record<string, unknown>;
}

export interface DemoCrmState {
  messages: DemoCrmMessageItem[];
  leads: DemoCrmLeadItem[];
  deliveries_received: number;
  rejected_signatures: number;
}

const MAX_STORE_ITEMS = 200;

declare global {
  // eslint-disable-next-line no-var
  var __demoCrmState: DemoCrmState | undefined;
}

function getState(): DemoCrmState {
  if (!globalThis.__demoCrmState) {
    globalThis.__demoCrmState = {
      messages: [],
      leads: [],
      deliveries_received: 0,
      rejected_signatures: 0,
    };
  }
  return globalThis.__demoCrmState;
}

/**
 * Verifies Connector Platform outbound webhook HMAC-SHA256 signature (Spec V2.0 Section 8.5):
 *   X-Connector-Signature: v1=<hex(HMAC-SHA256(timestamp + "." + rawBody, secret))>
 */
export function verifyConnectorWebhookSignature(input: {
  timestamp: string;
  rawBody: string;
  secret: string;
  signatureHeader: string;
}): boolean {
  if (!input.timestamp || !input.secret || !input.signatureHeader) {
    return false;
  }
  const digest = createHmac("sha256", input.secret)
    .update(`${input.timestamp}.${input.rawBody}`, "utf8")
    .digest("hex");
  const expected = `v1=${digest}`;
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(input.signatureHeader.trim(), "utf8");
  if (a.length !== b.length) {
    return false;
  }
  return timingSafeEqual(a, b);
}

export function recordRejectedSignature(): void {
  getState().rejected_signatures += 1;
}

export function ingestCanonicalWebhookEvent(
  event: Record<string, unknown>,
  deliveryId: string | null,
): void {
  const state = getState();
  state.deliveries_received += 1;

  const eventId = String(event.event_id ?? crypto.randomUUID());
  const eventType = String(event.event_type ?? "unknown");
  const data = (event.data ?? {}) as Record<string, unknown>;
  const provider = String(data.provider ?? event.provider ?? "unknown");
  const occurredAt = String(event.timestamp ?? event.occurred_at ?? new Date().toISOString());
  const receivedAt = new Date().toISOString();
  const metadata = (event.metadata ?? {}) as Record<string, unknown>;
  const sourceType = String(event.source_type ?? metadata.source_type ?? "WEBHOOK");

  if (eventType === "lead.created") {
    const contact = (data.contact ?? {}) as Record<string, unknown>;
    const leadData = (data.lead_data ?? data.lead ?? {}) as Record<string, unknown>;
    const manualMeta = (event.manual_capture ?? metadata.manual_capture ?? {}) as Record<
      string,
      unknown
    >;

    if (!state.leads.some((l) => l.event_id === eventId)) {
      state.leads.unshift({
        event_id: eventId,
        delivery_id: deliveryId,
        provider,
        event_type: eventType,
        occurred_at: occurredAt,
        received_at: receivedAt,
        contact_id: data.contact_id
          ? String(data.contact_id)
          : contact.id
            ? String(contact.id)
            : null,
        display_name: String(
          leadData.full_name ?? contact.display_name ?? leadData.display_name ?? "Unknown Lead",
        ),
        phone_number: leadData.phone_number
          ? String(leadData.phone_number)
          : contact.phone_number
            ? String(contact.phone_number)
            : null,
        email: leadData.email
          ? String(leadData.email)
          : contact.email
            ? String(contact.email)
            : null,
        interested_product: leadData.interested_product
          ? String(leadData.interested_product)
          : null,
        source_type: sourceType,
        captured_by: manualMeta.captured_by ? String(manualMeta.captured_by) : null,
        captured_at: manualMeta.captured_at ? String(manualMeta.captured_at) : null,
        confirmed_at: manualMeta.confirmed_at ? String(manualMeta.confirmed_at) : null,
        raw_event: event,
      });
      if (state.leads.length > MAX_STORE_ITEMS) {
        state.leads.length = MAX_STORE_ITEMS;
      }
    }
    return;
  }

  const contact = (data.contact ?? {}) as Record<string, unknown>;
  const message = (data.message ?? {}) as Record<string, unknown>;
  const content = (data.content ?? {}) as Record<string, unknown>;
  const conversation = (data.conversation ?? {}) as Record<string, unknown>;
  const connectionId = data.connection_id
    ? String(data.connection_id)
    : event.connection_id
      ? String(event.connection_id)
      : null;

  if (!state.messages.some((m) => m.event_id === eventId)) {
    state.messages.unshift({
      event_id: eventId,
      delivery_id: deliveryId,
      provider,
      event_type: eventType,
      occurred_at: occurredAt,
      received_at: receivedAt,
      contact_id: data.contact_id
        ? String(data.contact_id)
        : contact.id
          ? String(contact.id)
          : null,
      conversation_id: data.conversation_id
        ? String(data.conversation_id)
        : conversation.id
          ? String(conversation.id)
          : message.conversation_id
            ? String(message.conversation_id)
            : null,
      connection_id: connectionId,
      sender_name: data.sender_display_name
        ? String(data.sender_display_name)
        : contact.display_name
          ? String(contact.display_name)
          : null,
      text: String(content.text ?? message.text ?? data.text ?? JSON.stringify(data)),
      source_type: sourceType,
      raw_event: event,
    });
    if (state.messages.length > MAX_STORE_ITEMS) {
      state.messages.length = MAX_STORE_ITEMS;
    }
  }
}

export function getDemoCrmSnapshot(): DemoCrmState {
  return getState();
}

export function resetDemoCrmState(): void {
  globalThis.__demoCrmState = {
    messages: [],
    leads: [],
    deliveries_received: 0,
    rejected_signatures: 0,
  };
}
