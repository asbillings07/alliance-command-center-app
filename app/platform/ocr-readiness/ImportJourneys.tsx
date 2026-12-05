import { LocalTimestamp } from "@/app/alliances/[allianceId]/screenshots/LocalTimestamp";
import { getImportJourneys } from "@/app/src/lib/platform/importJourneys";
import type { ActivityPeriod } from "@/app/src/lib/platform/activityPeriod";
import { ActivityPeriodFilter } from "./ActivityPeriodFilter";

export async function ImportJourneys({ period }: { period: ActivityPeriod }) {
  const data = await getImportJourneys(period);
  return <section id="import-journeys" aria-labelledby="journey-heading" className="space-y-3 rounded-lg border border-border bg-surface p-4">
    <h3 id="journey-heading" className="text-lg font-semibold">Imports ending in confirmed scores</h3>
    <p>{data.live ? "WORD pilot · selected customer account" : "QA test imports · excluded from the real cohort"}</p>
    <ActivityPeriodFilter period={period} snapshot={false} anchor="import-journeys" />
    <p className="text-sm text-text-secondary">{data.start ? <><LocalTimestamp value={data.start.toISOString()} /> to </> : "Through "}<LocalTimestamp value={data.asOf.toISOString()} /></p>
    {data.started ? <p><strong>{data.confirmed} of {data.started} started imports</strong> have confirmed scores ({new Intl.NumberFormat("en", { style: "percent", maximumFractionDigits: 1 }).format(data.confirmed / data.started)}).</p>
      : <p>No measured imports started in this period. A confirmation rate is unavailable.</p>}
    <dl className="flex flex-wrap gap-x-8 gap-y-2">
      <div><dt>Awaiting a confirmed score</dt><dd>{data.started - data.confirmed}</dd></div>
      <div><dt>Retries within these imports</dt><dd>{data.retries}</dd></div>
    </dl>
    <details><summary className="cursor-pointer text-sm">How imports are counted</summary>
      <p className="mt-2 text-sm text-text-secondary">A ranking import starts with its first admitted scan. Multiple screenshots in one capture count once. Retrying or reopening a scan keeps its original import. At least one score from that import must be saved by the pilot user to count as confirmed. A failed scan or dismissed review stays open for a later save.</p>
      <p className="mt-2 text-sm text-text-secondary">{data.unmeasuredScans} scans in this period lack an import identifier and are excluded. Files rejected before scan admission and work done entirely with older scans are outside this measure.</p>
    </details>
  </section>;
}
