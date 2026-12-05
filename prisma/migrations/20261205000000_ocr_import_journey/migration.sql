ALTER TABLE "OcrEvaluationAttempt" ADD COLUMN "importJourneyId" UUID;
CREATE INDEX "ocr_import_journey_idx" ON "OcrEvaluationAttempt" ("allianceId", "actorUserId", "importJourneyId", "createdAt");
