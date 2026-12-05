import "server-only";
import { Prisma } from "@/app/generated/prisma/client";
import { prisma } from "../prisma";
import { requirePlatformAdmin } from "../auth/requirePlatformAdmin";
import { notFound } from "next/navigation";
import { productionPilotConfigured } from "../ocr/productionPilot";
import { isolatedOcrDatabaseAvailable } from "../ocr/isolatedDatabase";
import { activityStart, type ActivityPeriod } from "./activityPeriod";

type Cohort = { allianceId: string; actorId: string };
type Totals = { started: number; confirmed: number; retries: number; unmeasuredScans: number };

// Callers supply a trusted cohort. Null means all synthetic activity in the isolated QA database.
export function importJourneyQuery(cohort: Cohort | null, start: Date | null, asOf: Date) {
  return prisma.$queryRaw<Totals[]>(Prisma.sql`
    WITH scans AS (
      SELECT a.id, a."allianceId", a."actorUserId", a."importJourneyId", a."retryOf", a."createdAt"
      FROM "OcrEvaluationAttempt" a
      WHERE a."memberId" IS NULL AND a."createdAt" <= ${asOf}
        ${cohort ? Prisma.sql`AND a."allianceId" = ${cohort.allianceId} AND a."actorUserId" = ${cohort.actorId}` : Prisma.empty}
    ), journeys AS (
      SELECT a."allianceId", a."actorUserId", a."importJourneyId",
             count(a."retryOf")::int AS retries,
             bool_or(EXISTS (
               SELECT 1 FROM "OcrScoreSource" s
               JOIN "MemberMetricEntry" e ON e.id = s."entryId"
               JOIN "OcrScoreBatch" b ON b.id = e."ocrBatchId"
               WHERE s."attemptId" = a.id AND b."allianceId" = a."allianceId"
                 AND b."actorId" = a."actorUserId" AND b."savedAt" <= ${asOf}
             )) AS confirmed
      FROM scans a WHERE a."importJourneyId" IS NOT NULL
      GROUP BY a."allianceId", a."actorUserId", a."importJourneyId"
      ${start ? Prisma.sql`HAVING min(a."createdAt") >= ${start}` : Prisma.empty}
    )
    SELECT count(*)::int AS started, count(*) FILTER (WHERE confirmed)::int AS confirmed,
           coalesce(sum(retries), 0)::int AS retries,
           (SELECT count(*)::int FROM scans WHERE "importJourneyId" IS NULL
            ${start ? Prisma.sql`AND "createdAt" >= ${start}` : Prisma.empty}) AS "unmeasuredScans"
    FROM journeys`);
}

export async function getImportJourneys(period: ActivityPeriod) {
  await requirePlatformAdmin();
  const live = productionPilotConfigured();
  if (!live && !isolatedOcrDatabaseAvailable()) notFound();
  const cohort = live ? { allianceId: process.env.OCR_PILOT_ALLIANCE_ID!, actorId: process.env.OCR_PILOT_USER_ID! } : null;
  const asOf = new Date();
  const start = activityStart(period, asOf);
  const [totals] = await importJourneyQuery(cohort, start, asOf);
  return { ...totals, live, start, asOf };
}
