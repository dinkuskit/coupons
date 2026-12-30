import type { PluginContext } from "emdash/plugin";
import { db, PINNED_UNTIL, sha256 } from "./store.js";

export const CHECKOUT_HOLD_PROTOCOL_VERSION = 1 as const;
export const CHECKOUT_HOLD_REF_VERSION = 1 as const;
export const CHECKOUT_HOLD_REF_FORMAT = "dkh1:<kind>:<generation>:<uri_encoded_order_id>" as const;
export const MAX_DETERMINISTIC_HOLD_REF_LENGTH = 512 as const;
export const CHECKOUT_HOLD_CAPABILITIES_SCHEMA = "dinkuskit.coupons.checkout-hold-capabilities/v1" as const;
export const CHECKOUT_HOLD_RECEIPT_SCHEMA = "dinkuskit.coupons.checkout-hold-receipt/v1" as const;
export const CHECKOUT_HOLD_NOT_HELD_RECEIPT_SCHEMA = "dinkuskit.coupons.checkout-hold-not-held/v1" as const;
export const CHECKOUT_HOLD_KINDS = ["coupon"] as const;

export type CheckoutHoldKind = (typeof CHECKOUT_HOLD_KINDS)[number];
export type CheckoutHoldStatus = "pinned" | "released" | "consumed" | "not_held";

export type CheckoutHoldRejectionCode =
  | "INVALID_HOLD_REQUEST"
  | "PROTOCOL_VERSION_MISMATCH"
  | "STALE_GENERATION"
  | "ALREADY_CONSUMED"
  | "HOLD_FENCED_NOT_HELD"
  | "HOLD_FENCED_RELEASED"
  | "UNRESOLVED_RELEASE_OBLIGATION"
  | "HOLD_CONFLICT";

export interface CheckoutHoldCapabilitiesResponse {
  ok: true;
  schema: typeof CHECKOUT_HOLD_CAPABILITIES_SCHEMA;
  protocolVersion: typeof CHECKOUT_HOLD_PROTOCOL_VERSION;
  holdRefVersion: typeof CHECKOUT_HOLD_REF_VERSION;
  holdRefFormat: typeof CHECKOUT_HOLD_REF_FORMAT;
  notHeldReceiptSchema: typeof CHECKOUT_HOLD_NOT_HELD_RECEIPT_SCHEMA;
  holdReceiptSchema: typeof CHECKOUT_HOLD_RECEIPT_SCHEMA;
  capabilities: {
    deterministicHoldRefs: true;
    durableNotHeldFencing: true;
    generationFencing: true;
    atomicConsumptionSerialization: true;
    supersessionGate: "prohibit_unresolved_release";
  };
}

export interface CheckoutHoldPinReceipt {
  schema: typeof CHECKOUT_HOLD_RECEIPT_SCHEMA;
  receiptId: string;
  outcome: "pinned";
  orderId: string;
  generation: number;
  holdKind: CheckoutHoldKind;
  holdRef: string;
  operationKey: string;
  attemptId: string | null;
  linkedHoldRef: string | null;
  committedAt: string;
  ownershipVersion: number;
}

export interface CheckoutHoldReleaseReceipt {
  schema: typeof CHECKOUT_HOLD_RECEIPT_SCHEMA;
  receiptId: string;
  outcome: "released";
  orderId: string;
  generation: number;
  holdKind: CheckoutHoldKind;
  holdRef: string;
  operationKey: string;
  attemptId: string | null;
  linkedHoldRef: string | null;
  releasedRowIds: string[];
  committedAt: string;
  ownershipVersion: number;
}

export interface CheckoutHoldNotHeldReceipt {
  schema: typeof CHECKOUT_HOLD_NOT_HELD_RECEIPT_SCHEMA;
  receiptId: string;
  outcome: "not-held";
  fencedPin: true;
  orderId: string;
  generation: number;
  holdKind: CheckoutHoldKind;
  holdRef: string;
  operationKey: string;
  attemptId: string | null;
  committedAt: string;
  ownershipVersion: number;
}

export interface CheckoutHoldConsumedReceipt {
  schema: typeof CHECKOUT_HOLD_RECEIPT_SCHEMA;
  receiptId: string;
  outcome: "consumed";
  orderId: string;
  generation: number;
  holdKind: CheckoutHoldKind;
  holdRef: string;
  operationKey: string;
  attemptId: string | null;
  linkedHoldRef: string | null;
  committedAt: string;
  ownershipVersion: number;
}

export type CheckoutHoldTerminalReceipt =
  | CheckoutHoldReleaseReceipt
  | CheckoutHoldNotHeldReceipt
  | CheckoutHoldConsumedReceipt;

export interface DeterministicHoldSlot {
  generation: number;
  holdRef: string;
  attemptId: string | null;
  linkedHoldRef: string | null;
  couponDeadlineAt: number | null;
  pinOperationKey: string | null;
  releaseOperationKey: string | null;
  consumeOperationKey: string | null;
  status: CheckoutHoldStatus;
  pinReceipt: CheckoutHoldPinReceipt | null;
  terminalReceipt: CheckoutHoldTerminalReceipt | null;
}

export interface DeterministicPendingLink {
  generation: number;
  holdRef: string;
  linkedHoldRef: string;
  attemptId: string | null;
  operationKey: string;
  wasPinned?: boolean;
}

export interface DeterministicHoldRecord {
  kind: "dhold";
  orderId: string;
  holdKind: CheckoutHoldKind;
  currentGeneration: number;
  holdRef: string;
  attemptId: string | null;
  operationKey: string;
  linkedHoldRef: string | null;
  status: CheckoutHoldStatus;
  releaseObligated: boolean;
  version: number;
  updatedAt: string;
  slots: DeterministicHoldSlot[];
  pendingLinks?: DeterministicPendingLink[];
  until: string;
}

export interface NormalizedDeterministicHoldInput {
  orderId: string;
  generation: number;
  holdKind: CheckoutHoldKind;
  holdRef: string;
  operationKey: string;
  attemptId: string | null;
  linkedHoldRef: string | null;
}

/**
 * A refusal, in the shape of EmDash's own route error. EmDash's sandbox passes only the words of a thrown error back
 * to the caller (as ROUTE_ERROR, status 400), so the code leads the words as well.
 */
export class PluginRouteError extends Error {
  override name = "PluginRouteError";
  readonly retryable?: boolean;
  constructor(readonly code: string, message: string, readonly status: number, options?: { retryable?: boolean }) {
    super(`${code}: ${message}`);
    if (options?.retryable !== undefined) this.retryable = options.retryable;
  }
}

export function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  return Object.getPrototypeOf(value) === Object.prototype;
}

function failBadRequest(message: string, code = "BAD_REQUEST", status = 400): never {
  throw new PluginRouteError(code, message, status);
}

function assertBoundedTrimmedText(value: unknown, field: string, max = 200): string {
  if (typeof value !== "string") failBadRequest(`${field} must be a non-empty string.`);
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > max || trimmed !== value) {
    failBadRequest(`${field} must be a trimmed string between 1 and ${max} characters.`);
  }
  if (hasControlChars(value)) failBadRequest(`${field} contains invalid control characters.`);
  return value;
}

function normalizeHoldKind(value: unknown, field = "kind"): CheckoutHoldKind {
  if (value === "coupon" || value === "coupons") return "coupon";
  failBadRequest(`${field} must be 'coupon' or 'coupons'.`);
}

function assertGeneration(value: unknown, field = "generation"): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    failBadRequest(`${field} must be a non-negative safe integer.`);
  }
  return value;
}

/** Formats a deterministic versioned coupon hold reference for `(orderId, generation, kind)`. */
export function formatDeterministicCheckoutHoldRef(input: {
  orderId: string;
  generation: number;
  kind?: "coupon" | "coupons";
}): string {
  const orderId = assertBoundedTrimmedText(input.orderId, "orderId", 200);
  const generation = assertGeneration(input.generation, "generation");
  const kind = input.kind === undefined ? "coupon" : normalizeHoldKind(input.kind, "kind");
  const holdRef = `dkh1:${kind}:${generation}:${encodeURIComponent(orderId)}`;
  if (holdRef.length > MAX_DETERMINISTIC_HOLD_REF_LENGTH) {
    failBadRequest(`Encoded deterministic holdRef must be at most ${MAX_DETERMINISTIC_HOLD_REF_LENGTH} characters.`);
  }
  return holdRef;
}

/** Parses a canonical `dkh1:coupon:<generation>:<uri_encoded_order_id>` hold reference, or returns `null`. */
export function parseDeterministicCheckoutHoldRef(holdRef: string): {
  orderId: string;
  generation: number;
  holdKind: CheckoutHoldKind;
} | null {
  if (typeof holdRef !== "string" || holdRef.length > MAX_DETERMINISTIC_HOLD_REF_LENGTH || !holdRef.startsWith("dkh1:")) {
    return null;
  }
  const parts = holdRef.split(":");
  if (parts.length !== 4 || parts[0] !== "dkh1") return null;
  const [, rawKind, rawGeneration, rawOrderId] = parts;
  if (rawKind !== "coupon" || !rawGeneration || !rawOrderId) return null;
  if (!/^(?:0|[1-9]\d*)$/u.test(rawGeneration)) return null;
  const generation = Number(rawGeneration);
  if (!Number.isSafeInteger(generation) || generation < 0) return null;
  let orderId: string;
  try {
    orderId = decodeURIComponent(rawOrderId);
  } catch {
    return null;
  }
  if (orderId.length === 0 || orderId.length > 200 || orderId.trim() !== orderId || hasControlChars(orderId)) {
    return null;
  }
  if (encodeURIComponent(orderId) !== rawOrderId) return null;
  return { orderId, generation, holdKind: "coupon" };
}

/** Validates capability preflight arguments and returns the negotiated checkout hold capabilities. */
export function negotiateCheckoutHoldCapabilities(input: unknown = {}): CheckoutHoldCapabilitiesResponse {
  if (input !== undefined && !isPlainRecord(input)) {
    failBadRequest("Capabilities preflight input must be a plain object.");
  }
  const record = input ?? {};
  for (const key of Object.keys(record)) {
    if (key !== "protocolVersion" && key !== "holdRefVersion" && key !== "notHeldReceiptSchema") {
      failBadRequest(`Unsupported capability preflight field '${key}'.`);
    }
  }
  if (record.protocolVersion !== undefined && record.protocolVersion !== CHECKOUT_HOLD_PROTOCOL_VERSION) {
    failBadRequest(
      `Unsupported protocolVersion; expected ${CHECKOUT_HOLD_PROTOCOL_VERSION}.`,
      "PROTOCOL_VERSION_MISMATCH",
      409,
    );
  }
  if (record.holdRefVersion !== undefined && record.holdRefVersion !== CHECKOUT_HOLD_REF_VERSION) {
    failBadRequest(
      `Unsupported holdRefVersion; expected ${CHECKOUT_HOLD_REF_VERSION}.`,
      "PROTOCOL_VERSION_MISMATCH",
      409,
    );
  }
  if (record.notHeldReceiptSchema !== undefined && record.notHeldReceiptSchema !== CHECKOUT_HOLD_NOT_HELD_RECEIPT_SCHEMA) {
    failBadRequest(
      `Unsupported notHeldReceiptSchema; expected ${CHECKOUT_HOLD_NOT_HELD_RECEIPT_SCHEMA}.`,
      "PROTOCOL_VERSION_MISMATCH",
      409,
    );
  }
  return {
    ok: true,
    schema: CHECKOUT_HOLD_CAPABILITIES_SCHEMA,
    protocolVersion: CHECKOUT_HOLD_PROTOCOL_VERSION,
    holdRefVersion: CHECKOUT_HOLD_REF_VERSION,
    holdRefFormat: CHECKOUT_HOLD_REF_FORMAT,
    notHeldReceiptSchema: CHECKOUT_HOLD_NOT_HELD_RECEIPT_SCHEMA,
    holdReceiptSchema: CHECKOUT_HOLD_RECEIPT_SCHEMA,
    capabilities: {
      deterministicHoldRefs: true,
      durableNotHeldFencing: true,
      generationFencing: true,
      atomicConsumptionSerialization: true,
      supersessionGate: "prohibit_unresolved_release",
    },
  };
}

export function isDeterministicHoldInput(input: Record<string, unknown>): boolean {
  return (
    Object.hasOwn(input, "generation") ||
    Object.hasOwn(input, "kind") ||
    Object.hasOwn(input, "holdKind") ||
    Object.hasOwn(input, "linkedHoldRef") ||
    Object.hasOwn(input, "linkedOperationId") ||
    (typeof input.holdRef === "string" && input.holdRef.startsWith("dkh1:"))
  );
}

const PIN_ALLOWED_KEYS = new Set([
  "orderId",
  "generation",
  "kind",
  "holdKind",
  "holdRef",
  "operationKey",
  "attemptId",
  "linkedHoldRef",
  "linkedOperationId",
]);

const RELEASE_ALLOWED_KEYS = new Set([
  "orderId",
  "generation",
  "kind",
  "holdKind",
  "holdRef",
  "operationKey",
  "attemptId",
]);

function normalizeDeterministicControlInput(
  input: Record<string, unknown>,
  allowedKeys: ReadonlySet<string>,
): NormalizedDeterministicHoldInput {
  for (const key of Object.keys(input)) {
    if (!allowedKeys.has(key)) failBadRequest(`Unsupported hold field '${key}'.`);
  }
  const operationKey = assertBoundedTrimmedText(input.operationKey, "operationKey", 200);
  const attemptId =
    input.attemptId === undefined || input.attemptId === null
      ? null
      : assertBoundedTrimmedText(input.attemptId, "attemptId", 200);

  let linkedHoldRef: string | null = null;
  if (allowedKeys.has("linkedHoldRef")) {
    const rawLinked = input.linkedHoldRef === undefined || input.linkedHoldRef === null
      ? null
      : assertBoundedTrimmedText(input.linkedHoldRef, "linkedHoldRef", 200);
    const rawLinkedOp = input.linkedOperationId === undefined || input.linkedOperationId === null
      ? null
      : assertBoundedTrimmedText(input.linkedOperationId, "linkedOperationId", 200);
    if (rawLinked !== null && rawLinkedOp !== null && rawLinked !== rawLinkedOp) {
      failBadRequest("linkedHoldRef and linkedOperationId disagree.");
    }
    linkedHoldRef = rawLinked ?? rawLinkedOp;
  }

  let explicitKind: CheckoutHoldKind | undefined;
  if (input.kind !== undefined && input.holdKind !== undefined) {
    const left = normalizeHoldKind(input.kind, "kind");
    const right = normalizeHoldKind(input.holdKind, "holdKind");
    if (left !== right) failBadRequest("kind and holdKind disagree.");
    explicitKind = left;
  } else if (input.kind !== undefined) {
    explicitKind = normalizeHoldKind(input.kind, "kind");
  } else if (input.holdKind !== undefined) {
    explicitKind = normalizeHoldKind(input.holdKind, "holdKind");
  }

  const rawHoldRef =
    input.holdRef === undefined
      ? undefined
      : assertBoundedTrimmedText(input.holdRef, "holdRef", MAX_DETERMINISTIC_HOLD_REF_LENGTH);
  let parsedRef: ReturnType<typeof parseDeterministicCheckoutHoldRef> = null;
  if (rawHoldRef !== undefined) {
    parsedRef = parseDeterministicCheckoutHoldRef(rawHoldRef);
    if (parsedRef === null) failBadRequest("Malformed deterministic holdRef.");
  }

  const orderId =
    input.orderId === undefined
      ? parsedRef?.orderId ?? failBadRequest("orderId is required.")
      : assertBoundedTrimmedText(input.orderId, "orderId", 200);
  if (parsedRef && parsedRef.orderId !== orderId) {
    failBadRequest("holdRef orderId does not match orderId.");
  }

  const generation =
    input.generation === undefined
      ? parsedRef?.generation ?? failBadRequest("generation is required.")
      : assertGeneration(input.generation, "generation");
  if (parsedRef && parsedRef.generation !== generation) {
    failBadRequest("holdRef generation does not match generation.");
  }

  const holdKind = explicitKind ?? parsedRef?.holdKind ?? "coupon";
  if (parsedRef && parsedRef.holdKind !== holdKind) {
    failBadRequest("holdRef kind does not match holdKind.");
  }

  const holdRef = rawHoldRef ?? formatDeterministicCheckoutHoldRef({ orderId, generation, kind: holdKind });

  return { orderId, generation, holdKind, holdRef, operationKey, attemptId, linkedHoldRef };
}

export function normalizePinDeterministicHoldInput(input: Record<string, unknown>): NormalizedDeterministicHoldInput {
  return normalizeDeterministicControlInput(input, PIN_ALLOWED_KEYS);
}

export function normalizeReleaseDeterministicHoldInput(input: Record<string, unknown>): NormalizedDeterministicHoldInput {
  return normalizeDeterministicControlInput(input, RELEASE_ALLOWED_KEYS);
}

export const deterministicHoldKey = async (orderId: string, holdKind: CheckoutHoldKind = "coupon"): Promise<string> =>
  `dhold:${await sha256(JSON.stringify([holdKind, orderId]))}`;

export function isDeterministicHoldRecord(value: unknown): value is DeterministicHoldRecord {
  return (
    isPlainRecord(value) &&
    value.kind === "dhold" &&
    typeof value.orderId === "string" &&
    value.holdKind === "coupon" &&
    typeof value.currentGeneration === "number" &&
    Number.isSafeInteger(value.currentGeneration) &&
    typeof value.holdRef === "string" &&
    typeof value.status === "string" &&
    typeof value.releaseObligated === "boolean" &&
    typeof value.version === "number" &&
    Array.isArray(value.slots)
  );
}

export const newReceiptId = (): string => `rcpt_${crypto.randomUUID().replaceAll("-", "")}`;

export function findDeterministicSlot(record: DeterministicHoldRecord | null, generation: number): DeterministicHoldSlot | null {
  if (!record) return null;
  for (const slot of record.slots) {
    if (slot.generation === generation) return slot;
  }
  return null;
}

export function upsertDeterministicSlot(slots: readonly DeterministicHoldSlot[], nextSlot: DeterministicHoldSlot): DeterministicHoldSlot[] {
  const out: DeterministicHoldSlot[] = [];
  let replaced = false;
  for (const slot of slots) {
    if (slot.generation === nextSlot.generation) {
      out.push(nextSlot);
      replaced = true;
    } else {
      out.push(slot);
    }
  }
  if (!replaced) out.push(nextSlot);
  return out;
}

export function withoutPendingLink(
  links: readonly DeterministicPendingLink[] | undefined,
  generation: number,
): DeterministicPendingLink[] | undefined {
  if (!links?.length) return undefined;
  const filtered = links.filter(link => link.generation !== generation);
  return filtered.length ? filtered : undefined;
}

export function buildPinReceipt(
  input: NormalizedDeterministicHoldInput,
  committedAt: string,
  ownershipVersion: number,
): CheckoutHoldPinReceipt {
  return {
    schema: CHECKOUT_HOLD_RECEIPT_SCHEMA,
    receiptId: newReceiptId(),
    outcome: "pinned",
    orderId: input.orderId,
    generation: input.generation,
    holdKind: input.holdKind,
    holdRef: input.holdRef,
    operationKey: input.operationKey,
    attemptId: input.attemptId,
    linkedHoldRef: input.linkedHoldRef,
    committedAt,
    ownershipVersion,
  };
}

export function buildReleaseReceipt(
  input: NormalizedDeterministicHoldInput,
  linkedHoldRef: string | null,
  releasedRowIds: string[],
  committedAt: string,
  ownershipVersion: number,
): CheckoutHoldReleaseReceipt {
  return {
    schema: CHECKOUT_HOLD_RECEIPT_SCHEMA,
    receiptId: newReceiptId(),
    outcome: "released",
    orderId: input.orderId,
    generation: input.generation,
    holdKind: input.holdKind,
    holdRef: input.holdRef,
    operationKey: input.operationKey,
    attemptId: input.attemptId,
    linkedHoldRef,
    releasedRowIds,
    committedAt,
    ownershipVersion,
  };
}

export function buildNotHeldReceipt(
  input: NormalizedDeterministicHoldInput,
  committedAt: string,
  ownershipVersion: number,
): CheckoutHoldNotHeldReceipt {
  return {
    schema: CHECKOUT_HOLD_NOT_HELD_RECEIPT_SCHEMA,
    receiptId: newReceiptId(),
    outcome: "not-held",
    fencedPin: true,
    orderId: input.orderId,
    generation: input.generation,
    holdKind: input.holdKind,
    holdRef: input.holdRef,
    operationKey: input.operationKey,
    attemptId: input.attemptId,
    committedAt,
    ownershipVersion,
  };
}

export function buildConsumedReceipt(params: {
  orderId: string;
  generation: number;
  holdKind: CheckoutHoldKind;
  holdRef: string;
  operationKey: string;
  attemptId: string | null;
  linkedHoldRef: string | null;
  committedAt: string;
  ownershipVersion: number;
}): CheckoutHoldConsumedReceipt {
  return {
    schema: CHECKOUT_HOLD_RECEIPT_SCHEMA,
    receiptId: newReceiptId(),
    outcome: "consumed",
    orderId: params.orderId,
    generation: params.generation,
    holdKind: params.holdKind,
    holdRef: params.holdRef,
    operationKey: params.operationKey,
    attemptId: params.attemptId,
    linkedHoldRef: params.linkedHoldRef,
    committedAt: params.committedAt,
    ownershipVersion: params.ownershipVersion,
  };
}

/**
 * Atomically marks a deterministic checkout hold `(orderId, generation, "coupon")` as `consumed`
 * during `courier/inbox` settlement. Preserves existing `released` or `not_held` terminal receipts.
 * Returns any `linkedHoldRef` associated with the consumed slot or pending link when `params.linkedHoldRef` was null.
 */
export async function markDeterministicHoldConsumed(
  ctx: PluginContext,
  params: {
    orderId: string;
    generation: number | null;
    holdRef: string | null;
    linkedHoldRef: string | null;
    operationKey: string;
    committedAt: string;
  },
): Promise<{ linkedHoldRef: string | null }> {
  const { guesses } = db(ctx);
  const dKey = await deterministicHoldKey(params.orderId, "coupon");

  for (let tries = 0; tries < 4; tries++) {
    const snap = await guesses.getVersioned(dKey);
    const existing = snap && isDeterministicHoldRecord(snap.value) ? snap.value : null;

    if (!existing) {
      if (params.generation === null || params.holdRef === null) return { linkedHoldRef: null };
      const receipt = buildConsumedReceipt({
        orderId: params.orderId,
        generation: params.generation,
        holdKind: "coupon",
        holdRef: params.holdRef,
        operationKey: params.operationKey,
        attemptId: null,
        linkedHoldRef: params.linkedHoldRef,
        committedAt: params.committedAt,
        ownershipVersion: 1,
      });
      const next: DeterministicHoldRecord = {
        kind: "dhold",
        orderId: params.orderId,
        holdKind: "coupon",
        currentGeneration: params.generation,
        holdRef: params.holdRef,
        attemptId: null,
        operationKey: params.operationKey,
        linkedHoldRef: params.linkedHoldRef,
        status: "consumed",
        releaseObligated: false,
        version: 1,
        updatedAt: params.committedAt,
        slots: [
          {
            generation: params.generation,
            holdRef: params.holdRef,
            attemptId: null,
            linkedHoldRef: params.linkedHoldRef,
            couponDeadlineAt: null,
            pinOperationKey: null,
            releaseOperationKey: null,
            consumeOperationKey: params.operationKey,
            status: "consumed",
            pinReceipt: null,
            terminalReceipt: receipt,
          },
        ],
        until: PINNED_UNTIL,
      };
      const cas = await guesses.compareAndSet(dKey, null, next);
      if (cas.applied) return { linkedHoldRef: null };
      continue;
    }

    const explicitLinked = params.generation === null && params.linkedHoldRef !== null;
    const matchedSlotByLink = explicitLinked
      ? existing.slots.find(s => s.linkedHoldRef === params.linkedHoldRef) ?? null
      : null;
    const matchingPending =
      params.generation !== null
        ? existing.pendingLinks?.find(p => p.generation === params.generation) ?? null
        : explicitLinked
          ? existing.pendingLinks?.find(p => p.linkedHoldRef === params.linkedHoldRef) ?? null
          : existing.pendingLinks?.[0] ?? null;
    let targetGen: number | null;
    if (params.generation !== null) {
      targetGen = params.generation;
    } else if (explicitLinked) {
      if (matchedSlotByLink !== null) {
        targetGen = matchedSlotByLink.generation;
      } else if (matchingPending !== null) {
        targetGen = matchingPending.generation;
      } else {
        const currentSlot = existing.slots.length > 0 ? findDeterministicSlot(existing, existing.currentGeneration) : null;
        targetGen =
          currentSlot !== null && currentSlot.status === "pinned" && currentSlot.linkedHoldRef === null
            ? existing.currentGeneration
            : null;
      }
    } else {
      targetGen =
        existing.slots.length > 0 && existing.status === "pinned"
          ? existing.currentGeneration
          : matchingPending?.generation ?? null;
    }
    if (targetGen === null) return { linkedHoldRef: null };
    if (existing.currentGeneration >= 0 && targetGen < existing.currentGeneration) {
      return { linkedHoldRef: null };
    }

    const existingSlot = findDeterministicSlot(existing, targetGen);
    if (existingSlot) {
      if (existingSlot.status === "consumed" || existingSlot.status === "released" || existingSlot.status === "not_held") {
        return { linkedHoldRef: existingSlot.status === "consumed" ? existingSlot.linkedHoldRef : null };
      }
    } else if (existing.currentGeneration >= 0 && (existing.status === "pinned" || existing.releaseObligated)) {
      return { linkedHoldRef: null };
    }

    const nextVersion = existing.version + 1;
    const targetHoldRef =
      existingSlot?.holdRef ??
      matchingPending?.holdRef ??
      params.holdRef ??
      formatDeterministicCheckoutHoldRef({ orderId: params.orderId, generation: targetGen, kind: "coupon" });
    const targetLinkedRef = existingSlot?.linkedHoldRef ?? matchingPending?.linkedHoldRef ?? params.linkedHoldRef;
    const targetAttemptId = existingSlot?.attemptId ?? matchingPending?.attemptId ?? null;
    const receipt = buildConsumedReceipt({
      orderId: params.orderId,
      generation: targetGen,
      holdKind: "coupon",
      holdRef: targetHoldRef,
      operationKey: params.operationKey,
      attemptId: targetAttemptId,
      linkedHoldRef: targetLinkedRef,
      committedAt: params.committedAt,
      ownershipVersion: nextVersion,
    });
    const nextSlot: DeterministicHoldSlot = existingSlot
      ? {
          ...existingSlot,
          consumeOperationKey: params.operationKey,
          status: "consumed",
          terminalReceipt: receipt,
        }
      : {
          generation: targetGen,
          holdRef: targetHoldRef,
          attemptId: targetAttemptId,
          linkedHoldRef: targetLinkedRef,
          couponDeadlineAt: null,
          pinOperationKey: matchingPending?.operationKey ?? null,
          releaseOperationKey: null,
          consumeOperationKey: params.operationKey,
          status: "consumed",
          pinReceipt: null,
          terminalReceipt: receipt,
        };
    const pendingLinks = withoutPendingLink(existing.pendingLinks, targetGen);
    const next: DeterministicHoldRecord = {
      kind: "dhold",
      orderId: existing.orderId,
      holdKind: existing.holdKind,
      currentGeneration: targetGen,
      holdRef: targetHoldRef,
      attemptId: targetAttemptId,
      operationKey: params.operationKey,
      linkedHoldRef: targetLinkedRef,
      status: "consumed",
      releaseObligated: false,
      version: nextVersion,
      updatedAt: params.committedAt,
      slots: upsertDeterministicSlot(existing.slots, nextSlot),
      ...(pendingLinks ? { pendingLinks } : {}),
      until: PINNED_UNTIL,
    };
    const cas = await guesses.compareAndSet(dKey, snap?.revision ?? null, next);
    if (cas.applied) return { linkedHoldRef: params.linkedHoldRef === null ? targetLinkedRef : null };
  }
  throw new PluginRouteError("CONTENTION", "Concurrent deterministic hold update during settlement.", 409, { retryable: true });
}
