import "server-only";
import { readClientBuild } from "./clientBuild";
import { createHash, randomUUID } from "node:crypto";
import { Prisma, type AllianceRole, type OcrEvaluationAttempt } from "@/app/generated/prisma/client";
import { prisma } from "../prisma";
import { buildPermissionSet } from "../auth/permissions";
import { readIdentitySnapshot } from "../memberIdentity";
import { OCR_CAMPAIGN, OCR_CUSTOMER_RESOURCES, OCR_MAX_IMAGE_BYTES, OCR_MAX_RESULT_BYTES, OCR_RESERVATION_MICROS, OCR_RETENTION_MS, OCR_VERSION, OcrEvaluationError, requireOcrEvaluation } from "./config";
import { reserveBeforeProductionScan } from "./pilotAllowance";
import { productionPilotPairAllowed, usesOcrTestAllowance } from "./productionPilot";
import { requireOcrRollout } from "./rollout";
import { readOcrConsent, requireProcessingConsent } from "./consent";
import { qualityAllowed } from "./consentPolicy";
import { normalizeScreenshot } from "./image";
import type { OcrTransport } from "./provider";
import { RecognitionFailure, isDenseRecognition, recognitionFailureMessage, temporaryServiceOutcome } from "./recognitionFailure";
import { reviewDailyVs } from "./recognition";
import { readRankingContext } from "./rankingContext";
import { reviewRanking, type RankingRecognition, type RosterMember } from "./ranking";
import { allianceRejectionMessage, checkScreenshotAlliance, isAllianceRejection } from "./allianceEvidence";

export type EvaluationTarget = { allianceId: string; actorId: string; memberId: string | null; scope?: "batch" };
type Tx = Prisma.TransactionClient;

async function context(tx: Tx, target: EvaluationTarget, processing = true, consentRequired = true) {
  if (process.env.VERCEL_ENV === "production" && (target.scope !== "batch" || !productionPilotPairAllowed(target.actorId, target.allianceId))) throw new OcrEvaluationError("Screenshot import is unavailable for this account and alliance.");
  await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${target.actorId} FOR SHARE`;
  const actor = await tx.user.findUnique({ where: { id: target.actorId }, select: { id: true, displayName: true } });
  if (!actor) throw new OcrEvaluationError("Sign in again before evaluating a screenshot.");
  const consent = await readOcrConsent(tx, actor.id);
  if (consentRequired) requireProcessingConsent(consent);
  if (target.scope === "batch") {
    if (target.memberId) throw new OcrEvaluationError("Choose either a batch or a member review.");
    const [membership] = await tx.$queryRaw<{ role: AllianceRole }[]>`
      SELECT "role" FROM "AllianceMembership" WHERE "allianceId" = ${target.allianceId}
        AND "userId" = ${target.actorId} FOR SHARE`;
    if (!membership || !buildPermissionSet(membership.role).canImportMetrics) throw new OcrEvaluationError("You do not have permission to import ranking screenshots.");
    const alliance = await tx.alliance.findUnique({ where: { id: target.allianceId }, select: { id: true, name: true, server: true, identityVersion: true } });
    if (!alliance?.name.trim() || !alliance.server.trim()) throw new OcrEvaluationError("Review the alliance name and server before importing screenshots.");
    const { id: authorizedAllianceId, ...allianceIdentity } = alliance;
    await requireOcrRollout({ userId: actor.id, allianceId: authorizedAllianceId });
    const roster = await tx.allianceMember.findMany({ where: { allianceId: target.allianceId },
      select: { id: true, playerName: true, archivedAt: true, identityVersion: true }, orderBy: { id: "asc" }, take: 2001 });
    if (roster.length > 2000) throw new OcrEvaluationError("This trial supports up to 2,000 roster records.");
    const members: RosterMember[] = roster.map(m => ({ id: m.id, playerName: m.playerName, archived: !!m.archivedAt }));
    return { consent, memberId: null, actorName: actor.displayName, actorRole: membership.role, playerName: "Alliance ranking capture",
      allianceName: alliance.name, server: alliance.server, members,
      contextKey: createHash("sha256").update(JSON.stringify([allianceIdentity, membership.role, roster])).digest("hex") };
  }
  let memberId: string; let role: AllianceRole | "MEMBER"; let grantId: number | null = null;
  if (target.memberId) {
    const [membership] = await tx.$queryRaw<{ role: AllianceRole }[]>`
      SELECT "role" FROM "AllianceMembership" WHERE "allianceId" = ${target.allianceId}
        AND "userId" = ${target.actorId} FOR SHARE`;
    if (!membership || !buildPermissionSet(membership.role).canImportMetrics) throw new OcrEvaluationError("You do not have permission to review this member's screenshots.");
    role = membership.role; memberId = target.memberId;
  } else {
    const linked = await tx.allianceMember.findMany({ where: { allianceId: target.allianceId, userId: target.actorId }, select: { id: true }, take: 2 });
    if (linked.length !== 1) throw new OcrEvaluationError("Your member identity and access need leadership review before OCR is available.");
    memberId = linked[0].id; role = "MEMBER";
  }
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`member-identity:${memberId}`}, 0))`;
  await tx.$queryRaw`SELECT m."id" FROM "AllianceMember" m JOIN "Alliance" a ON a."id" = m."allianceId"
    WHERE m."id" = ${memberId} AND m."allianceId" = ${target.allianceId} FOR SHARE OF m, a`;
  const identity = await readIdentitySnapshot(tx, target.allianceId, memberId);
  if (role === "MEMBER") {
    const grant = await tx.memberSelfAccessDecision.findFirst({ where: { allianceId: target.allianceId, memberId }, orderBy: { id: "desc" } });
    if (!identity.confirmed || identity.member.userId !== target.actorId || !grant?.granted
      || grant.accountUserId !== target.actorId || grant.identityDecisionId !== identity.decisions[0]?.id) {
      throw new OcrEvaluationError("Your member identity and access need leadership review before OCR is available.");
    }
    grantId = grant.id;
  }
  if (processing && (identity.member.archivedAt || !identity.member.playerName.trim()
    || !identity.member.alliance.name.trim() || !identity.member.alliance.server.trim())) {
    throw new OcrEvaluationError("Review the active member's name, alliance and server before evaluating a screenshot.");
  }
  await requireOcrRollout({ userId: actor.id, allianceId: identity.member.alliance.id });
  return { consent, members: [] as RosterMember[], memberId, actorName: actor.displayName, actorRole: role, playerName: identity.member.playerName,
    allianceName: identity.member.alliance.name, server: identity.member.alliance.server,
    contextKey: JSON.stringify([identity.reviewKey, role, grantId]) };
}

function transaction<T>(fn: (tx: Tx) => Promise<T>) {
  return prisma.$transaction(fn, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 10_000 });
}

/** Discovery uses the same current authorization and flag as direct requests. */
export async function ocrEvaluationAvailable(target: EvaluationTarget): Promise<boolean> {
  try {
    requireOcrEvaluation(target.allianceId);
    await transaction(tx => context(tx, target, true, false));
    return true;
  } catch { return false; }
}

export async function loadEvaluationContext(target: EvaluationTarget) {
  requireOcrEvaluation(target.allianceId);
  return transaction(async tx => {
    const current = await context(tx, target, true, false);
    const attempts = await tx.ocrEvaluationAttempt.findMany({ where: {
      allianceId: target.allianceId, memberId: current.memberId,
      ...(current.actorRole === "MEMBER" ? { actorUserId: target.actorId } : {}),
    }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: 40 });
    const retryParents = await tx.ocrEvaluationAttempt.findMany({ where: {
      id: { in: attempts.flatMap(a => a.automaticRetry && a.retryOf ? [a.retryOf] : []) }, allianceId: target.allianceId, memberId: current.memberId,
      outcome: temporaryServiceOutcome, retryOf: null,
      ...(current.actorRole === "MEMBER" ? { actorUserId: target.actorId } : {}),
    }, select: { id: true, requestId: true, createdAt: true, actorUserId: true } });
    const grouped = new Map(retryParents.map(a => [a.id, a]));
    return { consent: current.consent, processingConsentId: current.consent.processing?.id ?? null, playerName: current.playerName, allianceName: current.allianceName, server: current.server,
      leader: current.actorRole !== "MEMBER", members: current.members, contextKey: current.contextKey,
      attempts: attempts.filter(a => !grouped.has(a.id)).slice(0, 20).map(a => ({
        firstAttemptAt: grouped.get(a.retryOf ?? "")?.createdAt.toISOString(),
        firstRequestId: a.actorUserId === target.actorId ? grouped.get(a.retryOf ?? "")?.requestId : undefined,
        ...auditView(a, target.actorId),
        ownRequestId: a.actorUserId === target.actorId ? a.requestId : null,
        retryable: target.scope === "batch" && a.status === "FAILED" && !isAllianceRejection(a) && !isDenseRecognition(a.outcome)
          && a.actorUserId === target.actorId && a.expiresAt > new Date() && a.contextKey === current.contextKey
          && a.processingConsentId === current.consent.processing?.id && a.processingVersion === OCR_VERSION
          && !attempts.some(child => child.retryOf === a.id),
      })) };
  });
}

// Reauthorize in the transaction which appends the confirmed scores.
export function batchWriteContext(tx: Tx, target: EvaluationTarget) {
  requireOcrEvaluation(target.allianceId);
  if (target.scope !== "batch" || target.memberId) throw new OcrEvaluationError("Choose a ranking batch.");
  return context(tx, target);
}

function auditView(attempt: OcrEvaluationAttempt, actorId: string) {
  return { id: attempt.id, importJourneyId: attempt.actorUserId === actorId ? attempt.importJourneyId : null, createdAt: attempt.createdAt.toISOString(), expiresAt: attempt.expiresAt.toISOString(),
    sourceFilename: attempt.sourceFilename, actorName: attempt.actorName, actorRole: attempt.actorRole, playerName: attempt.playerName,
    status: attempt.status, outcome: attempt.outcome, retryOf: attempt.retryOf };
}

async function unchanged(target: EvaluationTarget, key: string, processingConsentId: number) {
  requireOcrEvaluation(target.allianceId);
  await transaction(async tx => {
    const current = await context(tx, target);
    if (current.consent.processing?.id !== processingConsentId) throw new OcrEvaluationError("Your OCR preference changed. Reload before continuing.");
    if (current.contextKey !== key) throw new OcrEvaluationError("The member's identity or access changed. Reload and review the current details.");
  });
}

export async function authorizeScreenshotUpload(target: EvaluationTarget) {
  requireOcrEvaluation(target.allianceId);
  await transaction(tx => context(tx, target));
}

function uploadBasename(value?: string): string | null {
  const basename = value?.split(/[\\/]/u).pop()?.replace(/[\p{Cc}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, "").trim();
  if (!basename || basename === "." || basename === "..") return null;
  return Array.from(basename).slice(0, 255).join("");
}

export async function evaluateScreenshot(input: EvaluationTarget & {
  importJourneyId?: string; requestId: string; contextKey: string; bytes: Uint8Array; processingConsentId: number; retryOf?: string; automaticRetry?: boolean; sourceFilename?: string; clientBuild?: string | null;
}, transport: OcrTransport) {
  requireOcrEvaluation(input.allianceId);
  if (!Number.isSafeInteger(input.processingConsentId) || input.processingConsentId < 1) throw new OcrEvaluationError("Reload to review your OCR processing preference.");
  const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
  if (!uuid.test(input.requestId) || input.contextKey.length > 1500) throw new OcrEvaluationError("Reload this review before uploading.");
  if (input.importJourneyId && !uuid.test(input.importJourneyId)) throw new OcrEvaluationError("Reload this review before uploading.");
  if (input.automaticRetry && !input.retryOf) throw new OcrEvaluationError("Choose the original scan to retry.");
  if (input.retryOf && ((input.scope !== "batch" && !input.automaticRetry) || !/^[a-f0-9-]{36}$/i.test(input.retryOf))) throw new OcrEvaluationError("Choose a failed ranking screenshot.");
  await unchanged(input, input.contextKey, input.processingConsentId);
  const parent = input.retryOf ? await transaction(async tx => {
    const { attempt } = await authorizedAttempt(tx, input, input.retryOf!);
    if (input.automaticRetry && (attempt.retryOf || attempt.outcome !== temporaryServiceOutcome)) throw new OcrEvaluationError("This scan is unavailable for automatic retry.");
    if (attempt.actorUserId !== input.actorId || attempt.status !== "FAILED" || isAllianceRejection(attempt) || isDenseRecognition(attempt.outcome)
      || attempt.contextKey !== input.contextKey || attempt.processingConsentId !== input.processingConsentId
      || attempt.processingVersion !== OCR_VERSION) throw new OcrEvaluationError("This scan is unavailable for retry in the current review.");
    return attempt;
  }) : null;
  const image = await normalizeScreenshot(input.bytes);
  if (parent && image.digest !== parent.sourceDigest) throw new OcrEvaluationError("Choose the same screenshot as the failed scan.", "retry-needs-file");
  // Preflight cannot process or store the screenshot, and precedes spending.
  await transport.preflight();
  const testAllowance = usesOcrTestAllowance(input.actorId, input.allianceId);
  const resourceId = testAllowance ? OCR_CAMPAIGN : OCR_CUSTOMER_RESOURCES;
  const admitted = await transaction(async tx => {
    const current = await context(tx, input);
    if (current.consent.processing?.id !== input.processingConsentId) throw new OcrEvaluationError("Your OCR preference changed. Reload before continuing.");
    if (current.contextKey !== input.contextKey) throw new OcrEvaluationError("The member's identity or access changed. Reload this review.");
    // One shared ledger lock serializes reservations across every instance.
    await tx.$queryRaw`SELECT "id" FROM "OcrEvaluationBudget" WHERE "id" = ${resourceId} FOR UPDATE`;
    const requestKey = { actorUserId_requestId: { actorUserId: input.actorId, requestId: input.requestId } };
    const existing = await tx.ocrEvaluationAttempt.findUnique({ where: requestKey })
      ?? (await tx.ocrPendingRequest.findUnique({ where: requestKey, select: { attempt: true } }))?.attempt;
    if (existing) {
      if (existing.allianceId !== input.allianceId || existing.memberId !== current.memberId
        || existing.sourceDigest !== image.digest || existing.processingVersion !== OCR_VERSION
        || (parent && existing.retryOf !== parent.id) || existing.contextKey !== current.contextKey || existing.processingConsentId !== input.processingConsentId) throw new OcrEvaluationError("This upload reference belongs to a different review. Choose the screenshot again.");
      const child = existing.outcome === temporaryServiceOutcome ? await tx.ocrEvaluationAttempt.findFirst({
        where: { retryOf: existing.id, automaticRetry: true, allianceId: input.allianceId, actorUserId: input.actorId, memberId: current.memberId },
      }) : null;
      return { attempt: child ?? existing, dispatched: false };
    }
    async function reuse(attempt: OcrEvaluationAttempt) {
      if (attempt.status === "PROCESSING") {
        // A replay after this scan fails must still refer to the scan it joined.
        await tx.ocrPendingRequest.create({ data: { ...requestKey.actorUserId_requestId, attemptId: attempt.id } });
      }
      return { attempt, dispatched: false };
    }
    if (parent) {
      if (parent.expiresAt <= new Date()) throw new OcrEvaluationError("This screenshot has expired.");
      const child = await tx.ocrEvaluationAttempt.findUnique({ where: { retryOf: parent.id } });
      if (child) return reuse(child);
    }
    let retryOf = parent?.id ?? null;
    let importJourneyId = input.scope === "batch" ? input.importJourneyId ?? null : null;
    if (parent) importJourneyId = parent.importJourneyId;
    if (input.scope === "batch") {
      const duplicate = await tx.ocrEvaluationAttempt.findFirst({ where: { allianceId: input.allianceId, memberId: null,
        actorUserId: input.actorId, sourceDigest: image.digest, contextKey: current.contextKey, processingConsentId: input.processingConsentId,
        processingVersion: OCR_VERSION, expiresAt: { gt: new Date() } }, orderBy: { createdAt: "desc" } });
      if (duplicate && duplicate.id !== retryOf) {
        if (parent || duplicate.status !== "FAILED" || isAllianceRejection(duplicate)) return reuse(duplicate);
        // A new request for a failed file starts another attempt in the same history.
        retryOf = duplicate.id;
        importJourneyId = duplicate.importJourneyId;
      }
    }
    // Reopening saved evidence is free. If a fresh upload follows a completed
    // journey, it starts another task rather than enlarging an old numerator.
    if (!retryOf && importJourneyId && await tx.ocrEvaluationAttempt.findFirst({
      where: { allianceId: input.allianceId, actorUserId: input.actorId, importJourneyId,
        acceptedSources: { some: { entry: { ocrBatch: { actorId: input.actorId, allianceId: input.allianceId } } } } },
      select: { id: true },
    })) importJourneyId = input.requestId;
    const now = new Date(); const since = new Date(now); since.setUTCHours(0, 0, 0, 0);
    if (await tx.ocrEvaluationAttempt.count({ where: { actorUserId: input.actorId, createdAt: { gte: since } } }) >= 20) {
      throw new OcrEvaluationError("Your 20-scan daily evaluation limit has been reached. You can still review earlier scans.");
    }
    const reserved = await tx.ocrEvaluationBudget.updateMany({ where: { id: resourceId,
      ...(testAllowance && { reservedMicros: { lte: 5_000_000 - OCR_RESERVATION_MICROS }, attempts: { lt: 500 } }),
      storedBytes: { lte: 500 * 1024 * 1024 - image.bytes.length } },
      data: { ...(testAllowance && { reservedMicros: { increment: OCR_RESERVATION_MICROS }, attempts: { increment: 1 } }), storedBytes: { increment: image.bytes.length } } });
    if (reserved.count !== 1) throw new OcrEvaluationError("Screenshot scanning is paused. You can still use manual entry or spreadsheets where you have access.");
    const attempt = await tx.ocrEvaluationAttempt.create({ data: {
      id: randomUUID(), requestId: input.requestId, importJourneyId, retryOf, automaticRetry: input.automaticRetry === true, allianceId: input.allianceId, memberId: current.memberId,
      actorUserId: input.actorId, actorName: current.actorName, actorRole: current.actorRole,
      playerName: current.playerName, allianceName: current.allianceName, server: current.server,
      contextKey: current.contextKey, sourceDigest: image.digest, processingVersion: OCR_VERSION,
      clientBuild: readClientBuild(input.clientBuild),
      sourceFilename: parent?.sourceFilename ?? uploadBasename(input.sourceFilename),
      processingConsentId: current.consent.processing!.id, qualityConsentId: qualityAllowed(current.consent) ? current.consent.quality!.id : null,
      imageBytes: image.bytes.length, createdAt: now, expiresAt: new Date(now.getTime() + OCR_RETENTION_MS),
    } });
    return { attempt, dispatched: true };
  });
  function uploadResult(row: OcrEvaluationAttempt) {
    return { ...auditView(row, input.actorId), newJourney: row.importJourneyId === input.requestId && row.importJourneyId !== input.importJourneyId };
  }
  if (!admitted.dispatched) return uploadResult(admitted.attempt);
  const attempt = admitted.attempt;
  let failureStage = "allowance";
  try {
    if (testAllowance) await reserveBeforeProductionScan(attempt.id);
    failureStage = "access-check";
    await unchanged(input, attempt.contextKey, input.processingConsentId);
    failureStage = "source-storage";
    await transport.put(`${attempt.id}/source.png`, image.bytes, "image/png");
    failureStage = "access-check";
    await unchanged(input, attempt.contextKey, input.processingConsentId);
    failureStage = "recognition";
    const recognition = await transport.recognize(image);
    failureStage = "access-check";
    await unchanged(input, attempt.contextKey, input.processingConsentId);
    failureStage = "ranking-analysis";
    const rankingContext = await readRankingContext(image.bytes, recognition);
    const content = Buffer.from(JSON.stringify({ ...recognition, rankingContext }));
    if (content.length > OCR_MAX_RESULT_BYTES) throw new RecognitionFailure("retained-result-too-large");
    failureStage = "access-check";
    await unchanged(input, attempt.contextKey, input.processingConsentId);
    failureStage = "result-storage";
    await transport.put(`${attempt.id}/recognition.json`, content, "application/json");
    failureStage = "finalization";
    const complete = await transaction(async tx => {
      const current = await context(tx, input);
      if (current.consent.processing?.id !== input.processingConsentId) throw new OcrEvaluationError("Your OCR preference changed. Reload before continuing.");
      if (current.contextKey !== attempt.contextKey) throw new OcrEvaluationError("The member's identity or access changed. Reload this review.");
      const allianceEvidence = checkScreenshotAlliance({ ...recognition, rankingContext }, { name: attempt.allianceName, server: attempt.server });
      return tx.ocrEvaluationAttempt.update({ where: { id: attempt.id }, data: allianceEvidence === "matched"
        ? { status: "READY", outcome: "recognition-ready" }
        : { status: "FAILED", outcome: `alliance-${allianceEvidence}` } });
    });
    return uploadResult(complete);
  } catch (error) {
    // Never log provider errors: they may contain image bytes or recognized text.
    const outcome = `processing-failed:${error instanceof RecognitionFailure ? error.reason : failureStage}`;
    const failed = await prisma.ocrEvaluationAttempt.updateMany({ where: { id: attempt.id, status: "PROCESSING" }, data: { status: "FAILED", outcome } });
    if (failed.count === 1 && outcome === temporaryServiceOutcome && !attempt.retryOf) {
      // This response alone schedules the retry. History and duplicate requests
      // return the plain audit record and can never schedule a second dispatch.
      return { ...uploadResult({ ...attempt, status: "FAILED", outcome }), retryOnce: true };
    }
    if (failed.count === 1 && input.scope === "batch" && isDenseRecognition(outcome)) return uploadResult({ ...attempt, status: "FAILED", outcome });
    if (input.automaticRetry && error instanceof RecognitionFailure) return uploadResult({ ...attempt, status: "FAILED", outcome });
    if (error instanceof OcrEvaluationError) throw error;
    const detail = recognitionFailureMessage(outcome);
    if (detail) throw new OcrEvaluationError(detail, outcome);
    throw new OcrEvaluationError("The scan did not complete. No scores changed. It will not be retried automatically; reload to check its history before choosing another scan.");
  }
}

async function authorizedAttempt(tx: Tx, target: EvaluationTarget, id: string) {
  const current = await context(tx, target, false);
  const attempt = await tx.ocrEvaluationAttempt.findFirst({ where: { id, allianceId: target.allianceId, memberId: current.memberId,
    ...(current.actorRole === "MEMBER" ? { actorUserId: target.actorId } : {}) } });
  if (!attempt) throw new OcrEvaluationError("This screenshot is not available to this account.");
  if (attempt.expiresAt.getTime() <= Date.now()) throw new OcrEvaluationError("The 30-day screenshot and recognition retention period has ended. Its upload history remains available.");
  return { attempt, current };
}

export async function readEvaluationContent(target: EvaluationTarget, id: string, kind: "image" | "result", transport: OcrTransport) {
  requireOcrEvaluation(target.allianceId);
  const attempt = await transaction(async tx => {
    const { attempt } = await authorizedAttempt(tx, target, id);
    if (isAllianceRejection(attempt)) throw new OcrEvaluationError(allianceRejectionMessage(attempt.outcome), attempt.outcome);
    if (attempt.status !== "READY") throw new OcrEvaluationError("Recognition is not ready. Interrupted scans are never automatically retried.");
    const resourceId = usesOcrTestAllowance(target.actorId, target.allianceId) ? OCR_CAMPAIGN : OCR_CUSTOMER_RESOURCES;
    const reserved = await tx.ocrEvaluationBudget.updateMany({ where: { id: resourceId, reads: { lt: 5000 } }, data: { reads: { increment: 1 } } });
    if (!reserved.count) throw new OcrEvaluationError("The evaluation viewing limit has been reached.");
    return attempt;
  });
  // A source-image URL must not bypass the same alliance check as its result.
  // Requalify older READY scans against the current alliance, without rescanning.
  if (kind === "image") {
    await readEvaluationContent(target, id, "result", transport);
  }
  const bytes = await transport.read(`${attempt.id}/${kind === "image" ? "source.png" : "recognition.json"}`, kind === "image" ? OCR_MAX_IMAGE_BYTES : OCR_MAX_RESULT_BYTES);
  // Revocation/expiry while storage is responding must not disclose content.
  const { current } = await transaction(tx => authorizedAttempt(tx, target, id));
  if (kind === "image") {
    if (current.allianceName !== attempt.allianceName || current.server !== attempt.server) {
      throw new OcrEvaluationError("The alliance identity changed since this scan. Start a new review with the current alliance details. No results were added.");
    }
    if (createHash("sha256").update(bytes).digest("hex") !== attempt.sourceDigest) {
      throw new OcrEvaluationError("The retained screenshot could not be verified. No scores changed.");
    }
    return bytes;
  }
  const recognition = JSON.parse(Buffer.from(bytes).toString()) as RankingRecognition;
  const evidence = checkScreenshotAlliance(recognition, { name: current.allianceName, server: current.server });
  if (evidence !== "matched") throw new OcrEvaluationError(allianceRejectionMessage(`alliance-${evidence}`), `alliance-${evidence}`);
  if (current.allianceName !== attempt.allianceName || current.server !== attempt.server) {
    throw new OcrEvaluationError("The alliance identity changed since this scan. Start a new review with the current alliance details. No results were added.");
  }
  return { recognition, batchReview: target.scope === "batch" ? reviewRanking(recognition, current.members) : null, review: reviewDailyVs(recognition, attempt.playerName), attempt: auditView(attempt, target.actorId),
    capturedTarget: { playerName: attempt.playerName, allianceName: attempt.allianceName, server: attempt.server },
    contextChanged: current.contextKey !== attempt.contextKey };
}
