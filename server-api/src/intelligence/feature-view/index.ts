/**
 * Public contract of the site-hour feature view (v1). Later engine modules
 * (forecasting, battery model, planner, shadow evaluation) import from here
 * only, never from Prisma or the stored collections.
 */
export type { SiteHour, SiteHourFlag } from './site-hour';
export {
  FEATURE_VIEW_VERSION,
  QUALITY,
  socComparable,
  socMismatch,
} from './site-hour';
export type { Dependency, DependencyStatus } from './quality';
export { QUALITY_REPORT_VERSION, qualityReport } from './quality';
export type { HourSlot } from './local-hour';
export { localHourParts, localHourStart } from './local-hour';
