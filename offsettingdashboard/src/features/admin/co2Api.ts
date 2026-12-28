import { baseAPI } from '../../lib/api/api'
import type { Co2UnavailableReason, EmissionBasis, EmissionGas, FactorDataStatus } from '../solar/api'

/**
 * Admin CO₂ API (design/CO2-TRACKING-DESIGN.md sections 7, 7a, 10): factors,
 * country policies, sale periods, monitored sources, tasks, coverage and
 * notifications. The server enforces ADMIN and the two-admin rules; this
 * client only offers the actions.
 */

export type FactorStatus = 'DRAFT' | 'VERIFIED' | 'REJECTED' | 'WITHDRAWN'
export type PolicyStatus = 'DRAFT' | 'ACTIVE' | 'SUPERSEDED' | 'REJECTED'
export type PublisherKind = 'GOVERNMENT' | 'REGULATOR' | 'INTERGOVERNMENTAL' | 'UTILITY' | 'NON_GOVERNMENTAL'
export type Denominator = 'CONSUMPTION' | 'GENERATION' | 'DELIVERED'
export type FactorOrigin = 'PUBLISHED' | 'DERIVED'
export type SourceAccess = 'DATASET' | 'WATCH_ONLY'
export type TaskStatus = 'OPEN' | 'DONE' | 'DISMISSED'

export const REQUIRED_APPROVALS = 2

export interface FactorInput {
  countryCode: string
  gridRegion?: string | null
  basis: EmissionBasis
  basisDetail?: string
  gas: EmissionGas
  includesUpstream: boolean
  denominator: Denominator
  year: number
  month?: number | null
  value: number
  unit: string
  dataStatus: FactorDataStatus
  origin: FactorOrigin
  derivation?: string
  publisher: string
  publisherKind: PublisherKind
  title: string
  edition?: string
  sourceUrl: string
  sourceLocator: string
  publishedAt?: string
  retrievedAt: string
  licence: string
  displayPermitted: boolean
  validUntil?: string | null
  note?: string
}

export interface AdminFactor extends Omit<FactorInput, 'gridRegion' | 'month' | 'basisDetail' | 'derivation' | 'edition' | 'publishedAt' | 'validUntil' | 'note'> {
  id: string
  gridRegion: string | null
  month: number | null
  basisDetail: string | null
  derivation: string | null
  edition: string | null
  publishedAt: string | null
  validUntil: string | null
  note: string | null
  gPerKwh: number
  status: FactorStatus
  /** Bumped on every edit; a verification is for the revision the admin saw. */
  revision: number
  /** Admins who edited the draft (they may not verify it). */
  editors: string[]
  createdBy: string
  createdAt: string
  verifiedAt: string | null
  statusReason: string | null
  correctsId: string | null
  supersededAt: string | null
  supersededById: string | null
  importedFromSourceId: string | null
  importLocator: string | null
  importedValueRaw: string | null
  verifications: { id: string; adminId: string; checked: string; at: string }[]
}

export interface PolicyInput {
  countryCode: string
  basis: EmissionBasis
  regionRequired?: boolean
  regions?: string[]
  maxCarryForwardYears?: number
  allowEarlierYears?: boolean
  allowDerived?: boolean
  allowedNonGovernmentalSources?: string[]
  proposalNote?: string
}

export interface AdminPolicy extends Required<Omit<PolicyInput, 'proposalNote'>> {
  id: string
  status: PolicyStatus
  proposedBy: string
  proposalNote: string | null
  createdAt: string
  activatedAt: string | null
  supersededAt: string | null
  approvals: { id: string; adminId: string; at: string }[]
}

export interface SourceInput {
  name: string
  publisher: string
  publisherKind: PublisherKind
  access: SourceAccess
  watchUrls: string[]
  format?: string
  mapping?: Record<string, unknown>
  countries?: string[]
  licence: string
  checkEveryHours?: number
}

export interface AdminSource extends Omit<SourceInput, 'format' | 'mapping' | 'countries' | 'checkEveryHours'> {
  id: string
  format: string | null
  mapping: Record<string, unknown> | null
  countries: string[]
  checkEveryHours: number
  licenceReviewedBy: string | null
  licenceReviewedAt: string | null
  licenceNote: string | null
  approvedBy: string[]
  enabled: boolean
  /** Raised by every material change; review, approve and enable name the one the admin saw. */
  revision: number
  lastCheckedAt: string | null
  lastChangedAt: string | null
  lastOutcome: string | null
  lastError: string | null
  createdBy: string
  createdAt: string
}

export interface SourceCheck {
  id: string
  url: string
  checkedAt: string
  httpStatus: number | null
  changed: boolean
  outcome: string
  draftsCreated: number
  note: string | null
}

export interface EmissionTask {
  id: string
  kind: string
  sourceId: string | null
  countryCode: string | null
  title: string
  detail: string | null
  url: string | null
  status: TaskStatus
  createdAt: string
  closedBy: string | null
  closedAt: string | null
  closeNote: string | null
}

export interface AdminNotification {
  id: string
  kind: string
  title: string
  body: string
  link: string | null
  emailedAt: string | null
  createdAt: string
  read: boolean
}

export interface SalePeriodInput {
  periodFrom: string
  periodTo: string
  registry: string
  deviceRef: string
  evidenceRef: string
  evidenceFile?: string
}

export interface SalePeriod extends Required<Omit<SalePeriodInput, 'evidenceFile'>> {
  id: string
  siteId: string
  evidenceFile: string | null
  recordedBy: string
  verifiedBy: string | null
  verifiedAt: string | null
  withdrawnBy: string | null
  withdrawnAt: string | null
  /** Withdrawal of a verified period: requested by one admin, confirmed by another. */
  withdrawRequestedBy: string | null
  withdrawRequestedAt: string | null
  withdrawRequestedReason: string | null
  createdAt: string
}

export interface CoverageCountry {
  countryCode: string
  name: string
  policy: { id: string; basis: EmissionBasis; regionRequired: boolean; regions: string[]; maxCarryForwardYears: number; allowDerived: boolean; allowedNonGovernmentalSources: string[] } | null
  draftPolicies: number
  draftFactors: number
  pendingCorrections: number
  verifiedFactors: number
  verifiedWithoutDisplayPermission: number
  regions: { region: string | null; latestVerifiedYear: number | null; coveredUntil: string | null; expiring: boolean; expired: boolean }[]
  sites: { siteId: string; name: string; gridRegion: string | null; availableToday: boolean; reason: Co2UnavailableReason | null }[]
  sitesUnavailable: number
}

export interface Coverage {
  today: string
  expiryWarningDays: number
  sitesWithoutCountry: number
  openTasks: number
  sources: { total: number; enabled: number; failing: AdminSource[] }
  countries: CoverageCountry[]
}

export interface AuditEntry {
  id: string
  entity: string
  entityId: string
  action: string
  actorId: string
  at: string
  detail: unknown
}

export interface Co2Reference {
  /** ISO 3166-1 alpha-2 codes. */
  countries: string[]
  units: string[]
}

interface Envelope<T> {
  data: T
}

const CO2 = 'Admin-Co2' as const
const q = (o: object) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null && v !== ''))
type Mut<A> = { id: string } & A

export const co2Api = baseAPI.injectEndpoints({
  endpoints: (b) => ({
    getCo2Reference: b.query<Envelope<Co2Reference>, void>({ query: () => '/co2/reference', keepUnusedDataFor: 3600 }),
    getCo2Coverage: b.query<Envelope<Coverage>, void>({ query: () => '/admin/emission-coverage', providesTags: [CO2] }),

    getEmissionFactors: b.query<Envelope<AdminFactor[]>, { country?: string; status?: FactorStatus }>({ query: (p) => ({ url: '/admin/emission-factors', params: q(p) }), providesTags: [CO2] }),
    createEmissionFactor: b.mutation<Envelope<AdminFactor>, FactorInput>({ query: (body) => ({ url: '/admin/emission-factors', method: 'POST', body }), invalidatesTags: [CO2] }),
    updateEmissionFactor: b.mutation<Envelope<AdminFactor>, Mut<Partial<FactorInput>>>({ query: ({ id, ...body }) => ({ url: `/admin/emission-factors/${id}`, method: 'PATCH', body }), invalidatesTags: [CO2] }),
    correctEmissionFactor: b.mutation<Envelope<AdminFactor>, Mut<Partial<FactorInput>>>({ query: ({ id, ...body }) => ({ url: `/admin/emission-factors/${id}/correct`, method: 'POST', body }), invalidatesTags: [CO2] }),
    verifyEmissionFactor: b.mutation<Envelope<AdminFactor>, Mut<{ checked: string; revision: number }>>({ query: ({ id, ...body }) => ({ url: `/admin/emission-factors/${id}/verify`, method: 'POST', body }), invalidatesTags: [CO2, 'Solar-Site'] }),
    factorAction: b.mutation<Envelope<AdminFactor>, Mut<{ action: 'reject' | 'withdraw' | 'revoke-display'; reason: string }>>({
      query: ({ id, action, reason }) => ({ url: `/admin/emission-factors/${id}/${action}`, method: 'POST', body: { reason } }),
      invalidatesTags: [CO2, 'Solar-Site'],
    }),

    getEmissionPolicies: b.query<Envelope<AdminPolicy[]>, { country?: string }>({ query: (p) => ({ url: '/admin/emission-policies', params: q(p) }), providesTags: [CO2] }),
    proposeEmissionPolicy: b.mutation<Envelope<AdminPolicy>, PolicyInput>({ query: (body) => ({ url: '/admin/emission-policies', method: 'POST', body }), invalidatesTags: [CO2] }),
    approveEmissionPolicy: b.mutation<Envelope<AdminPolicy>, string>({ query: (id) => ({ url: `/admin/emission-policies/${id}/approve`, method: 'POST' }), invalidatesTags: [CO2, 'Solar-Site'] }),
    rejectEmissionPolicy: b.mutation<Envelope<AdminPolicy>, Mut<{ reason: string }>>({ query: ({ id, ...body }) => ({ url: `/admin/emission-policies/${id}/reject`, method: 'POST', body }), invalidatesTags: [CO2] }),

    getEmissionSources: b.query<Envelope<AdminSource[]>, void>({ query: () => '/admin/emission-sources', providesTags: [CO2] }),
    getEmissionSourceChecks: b.query<Envelope<SourceCheck[]>, string>({ query: (id) => `/admin/emission-sources/${id}/checks`, providesTags: [CO2] }),
    createEmissionSource: b.mutation<Envelope<AdminSource>, SourceInput>({ query: (body) => ({ url: '/admin/emission-sources', method: 'POST', body }), invalidatesTags: [CO2] }),
    updateEmissionSource: b.mutation<Envelope<AdminSource>, Mut<Partial<SourceInput>>>({ query: ({ id, ...body }) => ({ url: `/admin/emission-sources/${id}`, method: 'PATCH', body }), invalidatesTags: [CO2] }),
    reviewSourceLicence: b.mutation<Envelope<AdminSource>, Mut<{ note: string; revision: number }>>({ query: ({ id, ...body }) => ({ url: `/admin/emission-sources/${id}/licence-review`, method: 'POST', body }), invalidatesTags: [CO2] }),
    sourceAction: b.mutation<Envelope<unknown>, Mut<{ action: 'approve' | 'enable' | 'disable' | 'check-now'; revision?: number }>>({
      query: ({ id, action, revision }) => ({ url: `/admin/emission-sources/${id}/${action}`, method: 'POST', body: revision === undefined ? {} : { revision } }),
      invalidatesTags: [CO2],
    }),

    getEmissionTasks: b.query<Envelope<EmissionTask[]>, { status?: TaskStatus }>({ query: (p) => ({ url: '/admin/emission-tasks', params: q(p) }), providesTags: [CO2] }),
    closeEmissionTask: b.mutation<Envelope<EmissionTask>, Mut<{ status: 'DONE' | 'DISMISSED'; note?: string }>>({ query: ({ id, ...body }) => ({ url: `/admin/emission-tasks/${id}/close`, method: 'POST', body }), invalidatesTags: [CO2] }),

    getAdminNotifications: b.query<Envelope<AdminNotification[]>, { unread?: boolean }>({ query: ({ unread }) => ({ url: '/admin/notifications', params: unread ? { unread: 'true' } : {} }), providesTags: [CO2] }),
    markNotificationRead: b.mutation<Envelope<unknown>, string>({ query: (id) => ({ url: `/admin/notifications/${id}/read`, method: 'POST' }), invalidatesTags: [CO2] }),

    getEmissionAudit: b.query<Envelope<AuditEntry[]>, { entity?: string; entityId?: string }>({ query: (p) => ({ url: '/admin/emission-audit', params: q(p) }), providesTags: [CO2] }),

    getSalePeriods: b.query<Envelope<SalePeriod[]>, string>({ query: (siteId) => `/admin/sites/${siteId}/certificate-sales`, providesTags: [CO2] }),
    createSalePeriod: b.mutation<Envelope<SalePeriod>, { siteId: string } & SalePeriodInput>({ query: ({ siteId, ...body }) => ({ url: `/admin/sites/${siteId}/certificate-sales`, method: 'POST', body }), invalidatesTags: [CO2] }),
    salePeriodAction: b.mutation<Envelope<SalePeriod>, { siteId: string; saleId: string; action: 'verify' | 'withdraw'; reason?: string }>({
      query: ({ siteId, saleId, action, reason }) => ({ url: `/admin/sites/${siteId}/certificate-sales/${saleId}/${action}`, method: 'POST', body: reason ? { reason } : {} }),
      invalidatesTags: (_r, _e, { siteId }) => [CO2, { type: 'Solar-Site', id: siteId }],
    }),

    // Country and grid region of a site: which emission factors its CO₂ estimate may use.
    updateSiteCo2Location: b.mutation<Envelope<unknown>, { siteId: string; countryCode: string | null; gridRegion: string | null }>({
      query: ({ siteId, ...body }) => ({ url: `/admin/sites/${siteId}`, method: 'PATCH', body }),
      invalidatesTags: (_r, _e, { siteId }) => ['Admin-Tenancy', CO2, { type: 'Solar-Site', id: siteId }],
    }),
  }),
})

export const {
  useGetCo2ReferenceQuery,
  useGetCo2CoverageQuery,
  useGetEmissionFactorsQuery,
  useCreateEmissionFactorMutation,
  useUpdateEmissionFactorMutation,
  useCorrectEmissionFactorMutation,
  useVerifyEmissionFactorMutation,
  useFactorActionMutation,
  useGetEmissionPoliciesQuery,
  useProposeEmissionPolicyMutation,
  useApproveEmissionPolicyMutation,
  useRejectEmissionPolicyMutation,
  useGetEmissionSourcesQuery,
  useGetEmissionSourceChecksQuery,
  useCreateEmissionSourceMutation,
  useUpdateEmissionSourceMutation,
  useReviewSourceLicenceMutation,
  useSourceActionMutation,
  useGetEmissionTasksQuery,
  useCloseEmissionTaskMutation,
  useGetAdminNotificationsQuery,
  useMarkNotificationReadMutation,
  useGetEmissionAuditQuery,
  useGetSalePeriodsQuery,
  useCreateSalePeriodMutation,
  useSalePeriodActionMutation,
  useUpdateSiteCo2LocationMutation,
} = co2Api
