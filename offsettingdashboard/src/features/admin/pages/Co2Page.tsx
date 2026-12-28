import { Select } from 'antd'
import { Bell, ExternalLink, Plus, RefreshCw } from 'lucide-react'
import { ReactNode, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { Button, LinkButton, StatusBadge, Tabs } from '../../../design'
import { DataTable } from '../../solar/components/tables'
import { useGetAdminSitesQuery } from '../api'
import {
  AdminFactor,
  AdminPolicy,
  AdminSource,
  CoverageCountry,
  EmissionTask,
  FactorStatus,
  REQUIRED_APPROVALS,
  SalePeriod,
  TaskStatus,
  useApproveEmissionPolicyMutation,
  useCloseEmissionTaskMutation,
  useCorrectEmissionFactorMutation,
  useCreateEmissionFactorMutation,
  useCreateEmissionSourceMutation,
  useCreateSalePeriodMutation,
  useFactorActionMutation,
  useGetAdminNotificationsQuery,
  useGetCo2CoverageQuery,
  useGetCo2ReferenceQuery,
  useGetEmissionAuditQuery,
  useGetEmissionFactorsQuery,
  useGetEmissionPoliciesQuery,
  useGetEmissionSourceChecksQuery,
  useGetEmissionSourcesQuery,
  useGetEmissionTasksQuery,
  useGetSalePeriodsQuery,
  useMarkNotificationReadMutation,
  useProposeEmissionPolicyMutation,
  useRejectEmissionPolicyMutation,
  useReviewSourceLicenceMutation,
  useSalePeriodActionMutation,
  useSourceActionMutation,
  useUpdateEmissionFactorMutation,
  useVerifyEmissionFactorMutation,
} from '../co2Api'
import { formatDate } from '../model'
import { Mono, Panel, QueryError, SelectFilter } from '../ui'
import { countryName, FACTOR_TONE, factorInputOf, POLICY_TONE, run } from '../co2Model'
import { Approvals, FactorDialog, PolicyDialog, SaleDialog, SourceDialog, TextPrompt } from './Co2Parts'

type Tab = 'coverage' | 'factors' | 'policies' | 'sources' | 'tasks' | 'notifications' | 'sales' | 'audit'
const TABS: { id: Tab; label: string }[] = [
  { id: 'coverage', label: 'Coverage' },
  { id: 'factors', label: 'Factors' },
  { id: 'policies', label: 'Country policies' },
  { id: 'sources', label: 'Sources' },
  { id: 'tasks', label: 'Tasks' },
  { id: 'notifications', label: 'Notifications' },
  { id: 'sales', label: 'Certificate sales' },
  { id: 'audit', label: 'Audit log' },
]

const REASON_TEXT: Record<string, string> = {
  'certificates-sold': 'certificates sold',
  'no-country': 'no country',
  'no-policy': 'no active policy',
  'no-region': 'no grid region',
  'no-verified-factor': 'no verified factor',
  'no-factor-for-year': 'no factor for this year',
}

/**
 * CO₂ estimate administration (design/CO2-TRACKING-DESIGN.md 7, 7a, 10).
 * Every value becomes usable only through the server's two-admin rules;
 * this page offers the actions and shows why a site has no estimate.
 */
export default function Co2Page() {
  const [params, setParams] = useSearchParams()
  const tab = (TABS.find((t) => t.id === params.get('tab'))?.id ?? 'coverage') as Tab
  const unread = useGetAdminNotificationsQuery({ unread: true }).data?.data.length ?? 0
  return (
    <div className='flex flex-col gap-3 pb-4'>
      <Tabs<Tab> label='CO₂ administration' value={tab} onChange={(id) => setParams({ tab: id })} items={TABS.map((t) => (t.id === 'notifications' && unread ? { ...t, label: `${t.label} (${unread})` } : t))} />
      {tab === 'coverage' && <CoverageTab />}
      {tab === 'factors' && <FactorsTab />}
      {tab === 'policies' && <PoliciesTab />}
      {tab === 'sources' && <SourcesTab />}
      {tab === 'tasks' && <TasksTab />}
      {tab === 'notifications' && <NotificationsTab />}
      {tab === 'sales' && <SalesTab />}
      {tab === 'audit' && <AuditTab />}
    </div>
  )
}

function Stat({ label, value, tone }: { label: string; value: ReactNode; tone?: 'warning' | 'critical' }) {
  return (
    <div className='rounded-lg border border-line bg-panel-2 px-3 py-2'>
      <p className='text-[11.5px] text-muted'>{label}</p>
      <p className={`tabular text-[18px] font-semibold ${tone === 'critical' ? 'text-danger' : tone === 'warning' ? 'text-gridp' : 'text-fg'}`}>{value}</p>
    </div>
  )
}

function CoverageTab() {
  const q = useGetCo2CoverageQuery()
  const c = q.data?.data
  if (q.isError) return <QueryError error={q.error} onRetry={q.refetch} what='CO₂ coverage' />
  return (
    <Panel title='Coverage by country' action={c && <span className='text-[12px] text-muted'>Expiry warning {c.expiryWarningDays} days ahead · {c.today}</span>}>
      {c && (
        <div className='mb-4 grid gap-2 sm:grid-cols-4'>
          <Stat label='Countries with sites' value={c.countries.length} />
          <Stat label='Sites without country' value={c.sitesWithoutCountry} tone={c.sitesWithoutCountry ? 'warning' : undefined} />
          <Stat label='Open tasks' value={c.openTasks} tone={c.openTasks ? 'warning' : undefined} />
          <Stat label='Sources enabled / failing' value={`${c.sources.enabled} / ${c.sources.failing.length}`} tone={c.sources.failing.length ? 'critical' : undefined} />
        </div>
      )}
      <DataTable<CoverageCountry>
        rows={c?.countries}
        loading={q.isFetching && !c}
        rowKey={(r) => r.countryCode}
        empty={{ title: 'No country in use', description: 'Set the CO₂ country of sites on the Sites page.' }}
        columns={[
          { title: 'Country', key: 'c', render: (_, r) => <span className='font-medium text-fg'>{`${r.name} (${r.countryCode})`}</span> },
          {
            title: 'Policy',
            key: 'p',
            render: (_, r) =>
              r.policy ? <StatusBadge tone='good'>{`Active · ${r.policy.basis}`}</StatusBadge> : <StatusBadge tone='warning'>{r.draftPolicies ? `${r.draftPolicies} draft` : 'None'}</StatusBadge>,
          },
          {
            title: 'Factors',
            key: 'f',
            render: (_, r) => (
              <span className='text-fg-2'>
                {r.verifiedFactors} verified · {r.draftFactors} draft
                {r.pendingCorrections > 0 && <span className='block text-[11.5px] text-gridp'>{r.pendingCorrections} correction{r.pendingCorrections === 1 ? '' : 's'} awaiting verification</span>}
                {r.verifiedWithoutDisplayPermission > 0 && <span className='block text-[11.5px] text-gridp'>{r.verifiedWithoutDisplayPermission} without display permission</span>}
              </span>
            ),
          },
          {
            title: 'Covered until',
            key: 'u',
            render: (_, r) => (
              <div className='flex flex-col gap-0.5'>
                {r.regions.length === 0 && '—'}
                {r.regions.map((g) => (
                  <span key={g.region ?? 'national'} className='text-[12px]'>
                    {g.region ?? 'national'}: {g.coveredUntil ?? '—'} {g.expired ? <StatusBadge tone='critical'>expired</StatusBadge> : g.expiring ? <StatusBadge tone='warning'>expiring</StatusBadge> : null}
                  </span>
                ))}
              </div>
            ),
          },
          {
            title: 'Sites today',
            key: 's',
            render: (_, r) => (
              <div className='flex flex-col gap-0.5 text-[12px]'>
                {r.sites.map((s) => (
                  <span key={s.siteId}>
                    {s.name}
                    {s.gridRegion ? ` (${s.gridRegion})` : ''}: {s.availableToday ? <StatusBadge tone='good'>estimate</StatusBadge> : <StatusBadge tone='neutral'>{REASON_TEXT[s.reason ?? ''] ?? 'unavailable'}</StatusBadge>}
                  </span>
                ))}
              </div>
            ),
          },
        ]}
      />
    </Panel>
  )
}

type Prompt = { title: string; label: string; submit: string; hint?: string; onSubmit: (text: string) => Promise<boolean> }

function usePrompt() {
  const [prompt, setPrompt] = useState<Prompt | null>(null)
  const [busy, setBusy] = useState(false)
  const node = prompt && (
    <TextPrompt
      title={prompt.title}
      label={prompt.label}
      hint={prompt.hint}
      submit={prompt.submit}
      busy={busy}
      onClose={() => setPrompt(null)}
      onSubmit={async (text) => {
        setBusy(true)
        const ok = await prompt.onSubmit(text)
        setBusy(false)
        if (ok) setPrompt(null)
      }}
    />
  )
  return { ask: setPrompt, node }
}

function FactorsTab() {
  const [status, setStatus] = useState<FactorStatus | ''>('')
  const [country, setCountry] = useState('')
  const q = useGetEmissionFactorsQuery({ status: status || undefined, country: country || undefined })
  const units = useGetCo2ReferenceQuery().data?.data.units ?? []
  const [create, created] = useCreateEmissionFactorMutation()
  const [update, updated] = useUpdateEmissionFactorMutation()
  const [correct, corrected] = useCorrectEmissionFactorMutation()
  const [verify] = useVerifyEmissionFactorMutation()
  const [action] = useFactorActionMutation()
  const [editing, setEditing] = useState<{ mode: 'create' | 'edit' | 'correct'; f?: AdminFactor } | null>(null)
  const { ask, node } = usePrompt()
  const rows = q.data?.data
  return (
    <Panel
      title={rows ? `${rows.length} emission factor${rows.length === 1 ? '' : 's'}` : 'Emission factors'}
      action={
        <Button variant='primary' onClick={() => setEditing({ mode: 'create' })}>
          <Plus size={16} /> New draft
        </Button>
      }
      toolbar={
        <>
          <SelectFilter<FactorStatus> label='Status' value={status} onChange={setStatus} options={(['DRAFT', 'VERIFIED', 'REJECTED', 'WITHDRAWN'] as const).map((s) => ({ value: s, label: s }))} />
          <label className='block min-w-[120px]'>
            <span className='mb-1 block text-[12px] font-medium text-muted'>Country</span>
            <input className='h-9 w-24 rounded-lg border border-line bg-panel px-2 text-[13px]' maxLength={2} value={country} onChange={(e) => setCountry(e.target.value.toUpperCase())} placeholder='All' />
          </label>
        </>
      }
    >
      {q.isError ? (
        <QueryError error={q.error} onRetry={q.refetch} what='emission factors' />
      ) : (
        <DataTable<AdminFactor>
          rows={rows}
          loading={q.isFetching && !rows}
          rowKey={(f) => f.id}
          pageSize={25}
          empty={{ title: 'No factors', description: 'Add a draft from a published source, or let an approved source import drafts.' }}
          columns={[
            {
              title: 'Country · period',
              key: 'c',
              render: (_, f) => (
                <div className='min-w-[120px]'>
                  <span className='font-medium text-fg'>{f.countryCode}</span>
                  {f.gridRegion && <Mono> {f.gridRegion}</Mono>} <span className='text-fg-2'>{f.month ? `${f.year}-${String(f.month).padStart(2, '0')}` : f.year}</span>
                  <span className='block text-[11.5px] text-muted'>
                    {f.basis} · {f.gas} · {f.dataStatus}
                  </span>
                </div>
              ),
            },
            {
              title: 'Value',
              key: 'v',
              render: (_, f) => (
                <span className='tabular'>
                  {f.value} {f.unit}
                  <span className='block text-[11.5px] text-muted'>= {f.gPerKwh} g/kWh</span>
                </span>
              ),
            },
            {
              title: 'Source',
              key: 's',
              render: (_, f) => (
                <div className='max-w-[280px] text-[12px]'>
                  <a href={f.sourceUrl} target='_blank' rel='noreferrer noopener' className='inline-flex items-center gap-1 text-accent-ink hover:underline'>
                    {f.publisher}
                    {f.edition ? `, ${f.edition}` : ''} <ExternalLink size={11} />
                  </a>
                  <span className='block text-muted'>{f.sourceLocator}</span>
                  {f.origin === 'DERIVED' && <StatusBadge tone='info'>derived</StatusBadge>}
                  {f.importedFromSourceId && <span className='block text-muted'>Imported{f.importLocator ? ` · ${f.importLocator}` : ''}</span>}
                  {!f.displayPermitted && <span className='block text-gridp'>Display not permitted</span>}
                </div>
              ),
            },
            {
              title: 'Status',
              key: 'st',
              render: (_, f) => (
                <div className='flex flex-col items-start gap-1'>
                  <StatusBadge tone={FACTOR_TONE[f.status]}>{f.supersededAt ? 'SUPERSEDED' : f.status}</StatusBadge>
                  {f.status === 'DRAFT' && <Approvals n={f.verifications.length} of={REQUIRED_APPROVALS} />}
                  {f.correctsId && <span className='text-[11.5px] text-muted'>Correction</span>}
                  {f.statusReason && <span className='max-w-[200px] text-[11.5px] text-muted'>{f.statusReason}</span>}
                </div>
              ),
            },
            {
              title: '',
              key: 'a',
              render: (_, f) => (
                <div className='flex flex-col items-start gap-0.5'>
                  {f.status === 'DRAFT' && (
                    <>
                      <LinkButton
                        onClick={() =>
                          ask({
                            title: `Verify ${f.countryCode} ${f.year}`,
                            label: 'What did you check against the source?',
                            hint: 'Value, unit, year, basis, gas and licence at the stated table/page.',
                            submit: 'Verify',
                            onSubmit: (checked) => run(verify({ id: f.id, checked, revision: f.revision }), 'Verification recorded', 'Not verified'),
                          })
                        }
                      >
                        Verify
                      </LinkButton>
                      <LinkButton onClick={() => setEditing({ mode: 'edit', f })}>Edit</LinkButton>
                      <LinkButton onClick={() => ask({ title: 'Reject draft', label: 'Reason', submit: 'Reject', onSubmit: (reason) => run(action({ id: f.id, action: 'reject', reason }), 'Draft rejected', 'Not rejected') })}>Reject</LinkButton>
                    </>
                  )}
                  {f.status === 'VERIFIED' && !f.supersededAt && (
                    <>
                      <LinkButton onClick={() => setEditing({ mode: 'correct', f })}>Correct</LinkButton>
                      {f.displayPermitted && (
                        <LinkButton onClick={() => ask({ title: 'Revoke display permission', label: 'Reason', submit: 'Revoke', onSubmit: (reason) => run(action({ id: f.id, action: 'revoke-display', reason }), 'Display permission revoked', 'Not revoked') })}>
                          Revoke display
                        </LinkButton>
                      )}
                      <LinkButton onClick={() => ask({ title: 'Withdraw factor', label: 'Reason', hint: 'Estimates that used it become unavailable until a replacement is verified.', submit: 'Withdraw', onSubmit: (reason) => run(action({ id: f.id, action: 'withdraw', reason }), 'Factor withdrawn', 'Not withdrawn') })}>
                        Withdraw
                      </LinkButton>
                    </>
                  )}
                </div>
              ),
            },
          ]}
        />
      )}
      {editing && (
        <FactorDialog
          title={editing.mode === 'create' ? 'New emission factor (draft)' : editing.mode === 'edit' ? 'Edit draft' : 'Propose a correction'}
          submit={editing.mode === 'correct' ? 'Create correction draft' : 'Save draft'}
          units={units}
          initial={factorInputOf(editing.f)}
          busy={created.isLoading || updated.isLoading || corrected.isLoading}
          onClose={() => setEditing(null)}
          onSubmit={async (v) => {
            const ok =
              editing.mode === 'create'
                ? await run(create(v), 'Draft saved', 'Draft not saved')
                : editing.mode === 'edit'
                ? await run(update({ id: editing.f!.id, ...v }), 'Draft updated', 'Draft not updated', 'Earlier verifications were cleared.')
                : await run(correct({ id: editing.f!.id, ...v }), 'Correction draft created', 'Correction not created', 'It replaces the verified factor once two admins verify it.')
            if (ok) setEditing(null)
          }}
        />
      )}
      {node}
    </Panel>
  )
}

function PoliciesTab() {
  const q = useGetEmissionPoliciesQuery({})
  const [propose, proposing] = useProposeEmissionPolicyMutation()
  const [approve] = useApproveEmissionPolicyMutation()
  const [reject] = useRejectEmissionPolicyMutation()
  const [open, setOpen] = useState(false)
  const { ask, node } = usePrompt()
  const rows = q.data?.data
  return (
    <Panel
      title='Country policies'
      action={
        <Button variant='primary' onClick={() => setOpen(true)}>
          <Plus size={16} /> Propose policy
        </Button>
      }
    >
      {q.isError ? (
        <QueryError error={q.error} onRetry={q.refetch} what='country policies' />
      ) : (
        <DataTable<AdminPolicy>
          rows={rows}
          loading={q.isFetching && !rows}
          rowKey={(p) => p.id}
          pageSize={25}
          empty={{ title: 'No policies', description: 'A country shows CO₂ estimates only with an active policy.' }}
          columns={[
            { title: 'Country', key: 'c', render: (_, p) => <span className='font-medium text-fg'>{`${countryName(p.countryCode)} (${p.countryCode})`}</span> },
            {
              title: 'Rules',
              key: 'r',
              render: (_, p) => (
                <div className='text-[12px] text-fg-2'>
                  {p.basis} · carry forward {Math.min(2, p.maxCarryForwardYears)} y{p.allowEarlierYears ? ' · earlier years' : ''}
                  {p.allowDerived ? ' · derived allowed' : ''}
                  {p.regionRequired && <span className='block'>Region required: {p.regions.join(', ') || '—'}</span>}
                  {!p.regionRequired && p.regions.length > 0 && <span className='block'>Regions: {p.regions.join(', ')}</span>}
                  {p.allowedNonGovernmentalSources.length > 0 && <span className='block'>NGO: {p.allowedNonGovernmentalSources.join(', ')}</span>}
                  {p.proposalNote && <span className='block text-muted'>{p.proposalNote}</span>}
                </div>
              ),
            },
            {
              title: 'Status',
              key: 's',
              render: (_, p) => (
                <div className='flex flex-col items-start gap-1'>
                  <StatusBadge tone={POLICY_TONE[p.status]}>{p.status}</StatusBadge>
                  {p.status === 'DRAFT' && <Approvals n={p.approvals.length} of={REQUIRED_APPROVALS} />}
                  <span className='text-[11.5px] text-muted'>{p.proposedBy === 'discovery' ? 'Proposed by discovery' : formatDate(p.createdAt)}</span>
                </div>
              ),
            },
            {
              title: '',
              key: 'a',
              render: (_, p) =>
                p.status === 'DRAFT' && (
                  <div className='flex flex-col items-start gap-0.5'>
                    <LinkButton onClick={() => run(approve(p.id), 'Approval recorded', 'Not approved')}>Approve</LinkButton>
                    <LinkButton onClick={() => ask({ title: 'Reject policy', label: 'Reason', submit: 'Reject', onSubmit: (reason) => run(reject({ id: p.id, reason }), 'Policy rejected', 'Not rejected') })}>Reject</LinkButton>
                  </div>
                ),
            },
          ]}
        />
      )}
      {open && <PolicyDialog busy={proposing.isLoading} onClose={() => setOpen(false)} onSubmit={async (v) => (await run(propose(v), 'Policy proposed', 'Policy not proposed', 'It becomes active after two approvals.')) && setOpen(false)} />}
      {node}
    </Panel>
  )
}

function SourceChecks({ id }: { id: string }) {
  const q = useGetEmissionSourceChecksQuery(id)
  const rows = q.data?.data
  if (!rows?.length) return <p className='text-[12px] text-muted'>{q.isFetching ? 'Loading…' : 'No checks yet.'}</p>
  return (
    <ul className='flex flex-col gap-0.5 text-[11.5px] text-fg-2'>
      {rows.slice(0, 10).map((c) => (
        <li key={c.id}>
          {formatDate(c.checkedAt)} · {c.outcome}
          {c.httpStatus ? ` (${c.httpStatus})` : ''}
          {c.changed ? ' · changed' : ''}
          {c.draftsCreated ? ` · ${c.draftsCreated} drafts` : ''}
          {c.note ? ` · ${c.note}` : ''}
        </li>
      ))}
    </ul>
  )
}

function SourcesTab() {
  const q = useGetEmissionSourcesQuery()
  const [create, creating] = useCreateEmissionSourceMutation()
  const [review] = useReviewSourceLicenceMutation()
  const [act] = useSourceActionMutation()
  const [open, setOpen] = useState(false)
  const [expanded, setExpanded] = useState<string | null>(null)
  const { ask, node } = usePrompt()
  const rows = q.data?.data
  return (
    <Panel
      title='Monitored sources'
      action={
        <Button variant='primary' onClick={() => setOpen(true)}>
          <Plus size={16} /> Add source
        </Button>
      }
    >
      <p className='mb-3 rounded-lg border border-line bg-panel-2 px-3 py-2.5 text-[12px] text-fg-2'>
        Sources are checked daily once enabled. Enabling needs a recorded licence and access-terms review and two administrator approvals. Changed datasets create drafts only; watched pages create tasks. Bot walls and robots.txt are respected, never bypassed.
      </p>
      {q.isError ? (
        <QueryError error={q.error} onRetry={q.refetch} what='sources' />
      ) : (
        <DataTable<AdminSource>
          rows={rows}
          loading={q.isFetching && !rows}
          rowKey={(s) => s.id}
          empty={{ title: 'No sources', description: 'No external source is configured. Add one only after its terms allow automated access.' }}
          columns={[
            {
              title: 'Source',
              key: 'n',
              render: (_, s) => (
                <div className='min-w-[180px] max-w-[320px]'>
                  <span className='font-medium text-fg'>{s.name}</span>
                  <span className='block text-[11.5px] text-muted'>
                    {s.publisher} · {s.access}
                    {s.format ? ` · ${s.format}` : ''} · every {s.checkEveryHours} h
                  </span>
                  {s.watchUrls.map((u) => (
                    <Mono key={u} className='block text-[11px]'>
                      {u}
                    </Mono>
                  ))}
                  {s.countries.length > 0 && <span className='block text-[11.5px] text-muted'>Countries: {s.countries.join(', ')}</span>}
                </div>
              ),
            },
            {
              title: 'Licence',
              key: 'l',
              render: (_, s) => (
                <div className='max-w-[240px] text-[12px] text-fg-2'>
                  {s.licence}
                  {s.licenceReviewedAt ? <span className='block text-batt'>Reviewed {formatDate(s.licenceReviewedAt, false)}</span> : <span className='block text-gridp'>Not reviewed</span>}
                  {s.licenceNote && <span className='block text-muted'>{s.licenceNote}</span>}
                </div>
              ),
            },
            {
              title: 'State',
              key: 's',
              render: (_, s) => (
                <div className='flex flex-col items-start gap-1'>
                  <StatusBadge tone={s.enabled ? 'good' : 'neutral'}>{s.enabled ? 'Enabled' : 'Disabled'}</StatusBadge>
                  <Approvals n={s.approvedBy.length} of={REQUIRED_APPROVALS} />
                  {s.lastCheckedAt && (
                    <span className='text-[11.5px] text-muted'>
                      {formatDate(s.lastCheckedAt)} · {s.lastOutcome}
                    </span>
                  )}
                  {s.lastError && <span className='max-w-[200px] text-[11.5px] text-danger'>{s.lastError}</span>}
                </div>
              ),
            },
            {
              title: '',
              key: 'a',
              render: (_, s) => (
                <div className='flex flex-col items-start gap-0.5'>
                  <LinkButton
                    onClick={() =>
                      ask({
                        title: `Licence review: ${s.name}`,
                        label: 'What do the terms allow?',
                        hint: 'Display to customers, automated access, attribution. Record the terms page you checked.',
                        submit: 'Record review',
                        onSubmit: (note) => run(review({ id: s.id, note, revision: s.revision }), 'Licence review recorded', 'Review not recorded'),
                      })
                    }
                  >
                    Licence review
                  </LinkButton>
                  {!s.enabled && <LinkButton onClick={() => run(act({ id: s.id, action: 'approve', revision: s.revision }), 'Approval recorded', 'Not approved')}>Approve</LinkButton>}
                  {s.enabled ? (
                    <>
                      <LinkButton onClick={() => run(act({ id: s.id, action: 'check-now' }), 'Check finished', 'Check failed')}>
                        <RefreshCw size={12} /> Check now
                      </LinkButton>
                      <LinkButton onClick={() => run(act({ id: s.id, action: 'disable' }), 'Source disabled', 'Not disabled')}>Disable</LinkButton>
                    </>
                  ) : (
                    <LinkButton onClick={() => run(act({ id: s.id, action: 'enable', revision: s.revision }), 'Source enabled', 'Not enabled')}>Enable</LinkButton>
                  )}
                  <LinkButton onClick={() => setExpanded(expanded === s.id ? null : s.id)}>{expanded === s.id ? 'Hide checks' : 'Checks'}</LinkButton>
                  {expanded === s.id && <SourceChecks id={s.id} />}
                </div>
              ),
            },
          ]}
        />
      )}
      {open && <SourceDialog busy={creating.isLoading} onClose={() => setOpen(false)} onSubmit={async (v) => (await run(create(v), 'Source added (disabled)', 'Source not added')) && setOpen(false)} />}
      {node}
    </Panel>
  )
}

function TasksTab() {
  const [status, setStatus] = useState<TaskStatus | ''>('OPEN')
  const q = useGetEmissionTasksQuery({ status: status || undefined })
  const [close] = useCloseEmissionTaskMutation()
  const { ask, node } = usePrompt()
  const rows = q.data?.data
  return (
    <Panel title='Tasks' toolbar={<SelectFilter<TaskStatus> label='Status' value={status} onChange={setStatus} options={(['OPEN', 'DONE', 'DISMISSED'] as const).map((s) => ({ value: s, label: s }))} />}>
      {q.isError ? (
        <QueryError error={q.error} onRetry={q.refetch} what='tasks' />
      ) : (
        <DataTable<EmissionTask>
          rows={rows}
          loading={q.isFetching && !rows}
          rowKey={(t) => t.id}
          pageSize={25}
          empty={{ title: 'No tasks', description: 'Watched pages that change, blocked sources and missing coverage appear here.' }}
          columns={[
            {
              title: 'Task',
              key: 't',
              render: (_, t) => (
                <div className='max-w-[420px]'>
                  <span className='font-medium text-fg'>{t.title}</span>
                  {t.detail && <span className='block text-[12px] text-fg-2'>{t.detail}</span>}
                  {t.url && (
                    <a href={t.url} target='_blank' rel='noreferrer noopener' className='inline-flex items-center gap-1 text-[12px] text-accent-ink hover:underline'>
                      Open <ExternalLink size={11} />
                    </a>
                  )}
                </div>
              ),
            },
            { title: 'Kind', key: 'k', render: (_, t) => <Mono>{t.kind}</Mono> },
            { title: 'Country', key: 'c', render: (_, t) => t.countryCode ?? '—' },
            { title: 'Created', key: 'd', render: (_, t) => formatDate(t.createdAt) },
            {
              title: '',
              key: 'a',
              render: (_, t) =>
                t.status === 'OPEN' ? (
                  <div className='flex flex-col items-start gap-0.5'>
                    <LinkButton onClick={() => ask({ title: 'Mark done', label: 'Note', submit: 'Done', onSubmit: (note) => run(close({ id: t.id, status: 'DONE', note }), 'Task closed', 'Not closed') })}>Done</LinkButton>
                    <LinkButton onClick={() => ask({ title: 'Dismiss task', label: 'Reason', submit: 'Dismiss', onSubmit: (note) => run(close({ id: t.id, status: 'DISMISSED', note }), 'Task dismissed', 'Not dismissed') })}>Dismiss</LinkButton>
                  </div>
                ) : (
                  <span className='text-[11.5px] text-muted'>
                    {t.status} {formatDate(t.closedAt)}
                    {t.closeNote ? ` · ${t.closeNote}` : ''}
                  </span>
                ),
            },
          ]}
        />
      )}
      {node}
    </Panel>
  )
}

function NotificationsTab() {
  const [unreadOnly, setUnreadOnly] = useState(false)
  const q = useGetAdminNotificationsQuery({ unread: unreadOnly })
  const [markRead] = useMarkNotificationReadMutation()
  const rows = q.data?.data
  return (
    <Panel
      title='Notifications'
      action={
        <label className='flex items-center gap-2 text-[12.5px] text-fg-2'>
          <input type='checkbox' checked={unreadOnly} onChange={(e) => setUnreadOnly(e.target.checked)} /> Unread only
        </label>
      }
    >
      {q.isError ? (
        <QueryError error={q.error} onRetry={q.refetch} what='notifications' />
      ) : !rows?.length ? (
        <p className='text-[12.5px] text-muted'>{q.isFetching ? 'Loading…' : 'No notifications.'}</p>
      ) : (
        <ul className='flex flex-col divide-y divide-line'>
          {rows.map((n) => (
            <li key={n.id} className={`flex items-start gap-3 py-2.5 ${n.read ? 'opacity-70' : ''}`}>
              <Bell size={15} className={`mt-0.5 shrink-0 ${n.read ? 'text-subtle' : 'text-accent-ink'}`} />
              <div className='min-w-0 flex-1'>
                <p className='text-[13px] font-medium text-fg'>{n.title}</p>
                <p className='whitespace-pre-line text-[12px] text-fg-2'>{n.body}</p>
                <p className='text-[11.5px] text-muted'>
                  {formatDate(n.createdAt)}
                  {n.emailedAt ? ' · emailed' : ''}
                  {n.link && (
                    <>
                      {' · '}
                      <a href={n.link} className='text-accent-ink hover:underline'>
                        Open
                      </a>
                    </>
                  )}
                </p>
              </div>
              {!n.read && <LinkButton onClick={() => run(markRead(n.id), 'Marked as read', 'Not marked')}>Mark read</LinkButton>}
            </li>
          ))}
        </ul>
      )}
    </Panel>
  )
}

function SalesTab() {
  const sites = useGetAdminSitesQuery({})
  const [params, setParams] = useSearchParams()
  const siteId = params.get('site') ?? ''
  const site = sites.data?.data.find((s) => s.id === siteId)
  const q = useGetSalePeriodsQuery(siteId, { skip: !siteId })
  const [create, creating] = useCreateSalePeriodMutation()
  const [act] = useSalePeriodActionMutation()
  const [open, setOpen] = useState(false)
  const { ask, node } = usePrompt()
  const rows = q.data?.data
  return (
    <Panel
      title='Certificate sale periods'
      action={
        <Button variant='primary' disabled={!site} onClick={() => setOpen(true)}>
          <Plus size={16} /> Record sale
        </Button>
      }
      toolbar={
        <label className='block w-full sm:w-80'>
          <span className='mb-1 block text-[12px] font-medium text-muted'>Site</span>
          <Select
            showSearch
            className='w-full'
            aria-label='Site'
            value={siteId || undefined}
            placeholder='Choose a site'
            optionFilterProp='label'
            loading={sites.isLoading}
            onChange={(v: string) => setParams({ tab: 'sales', site: v })}
            options={(sites.data?.data ?? []).map((s) => ({ value: s.id, label: `${s.name} · ${s.customer.name}` }))}
          />
        </label>
      }
    >
      {!siteId ? (
        <p className='text-[12.5px] text-muted'>Choose a site to see and record periods whose certificates were sold.</p>
      ) : q.isError ? (
        <QueryError error={q.error} onRetry={q.refetch} what='sale periods' />
      ) : (
        <DataTable<SalePeriod>
          rows={rows}
          loading={q.isFetching && !rows}
          rowKey={(s) => s.id}
          empty={{ title: 'No sale periods', description: 'Without verified sale periods the site’s estimate is shown with the certificate note where certificates are possible.' }}
          columns={[
            { title: 'Period', key: 'p', render: (_, s) => <span className='font-medium text-fg'>{`${s.periodFrom} – ${s.periodTo}`}</span> },
            {
              title: 'Registry · evidence',
              key: 'r',
              render: (_, s) => (
                <div className='text-[12px] text-fg-2'>
                  {s.registry} · {s.deviceRef}
                  <span className='block text-muted'>{s.evidenceRef}</span>
                </div>
              ),
            },
            {
              title: 'Status',
              key: 's',
              render: (_, s) => (
                <div className='flex flex-col items-start gap-1'>
                  <StatusBadge tone={s.withdrawnAt ? 'neutral' : s.verifiedAt ? 'good' : 'warning'}>{s.withdrawnAt ? 'Withdrawn' : s.verifiedAt ? 'Verified · estimate hidden' : 'Awaiting 2nd admin · no effect yet'}</StatusBadge>
                  {!s.withdrawnAt && s.withdrawRequestedAt && (
                    <span className='max-w-[220px] text-[11.5px] text-gridp'>
                      Withdrawal requested {formatDate(s.withdrawRequestedAt)}: {s.withdrawRequestedReason}. A second admin must confirm.
                    </span>
                  )}
                </div>
              ),
            },
            {
              title: '',
              key: 'a',
              render: (_, s) =>
                !s.withdrawnAt && (
                  <div className='flex flex-col items-start gap-0.5'>
                    {!s.verifiedAt && <LinkButton onClick={() => run(act({ siteId, saleId: s.id, action: 'verify' }), 'Sale period verified', 'Not verified')}>Verify</LinkButton>}
                    <LinkButton
                      onClick={() =>
                        ask({
                          title: s.withdrawRequestedAt ? 'Confirm withdrawal' : s.verifiedAt ? 'Request withdrawal' : 'Withdraw sale period',
                          label: 'Reason',
                          hint: s.verifiedAt ? 'Withdrawing a verified sale shows CO₂ estimates again for these days. A second admin must confirm.' : undefined,
                          submit: s.withdrawRequestedAt ? 'Confirm' : s.verifiedAt ? 'Request' : 'Withdraw',
                          onSubmit: (reason) =>
                            run(
                              act({ siteId, saleId: s.id, action: 'withdraw', reason }),
                              s.verifiedAt && !s.withdrawRequestedAt ? 'Withdrawal requested' : 'Sale period withdrawn',
                              'Not withdrawn',
                              s.verifiedAt && !s.withdrawRequestedAt ? 'A second admin must confirm.' : undefined,
                            ),
                        })
                      }
                    >
                      {s.withdrawRequestedAt ? 'Confirm withdrawal' : s.verifiedAt ? 'Request withdrawal' : 'Withdraw'}
                    </LinkButton>
                  </div>
                ),
            },
          ]}
        />
      )}
      {open && site && <SaleDialog siteName={site.name} busy={creating.isLoading} onClose={() => setOpen(false)} onSubmit={async (v) => (await run(create({ siteId, ...v }), 'Sale period recorded', 'Not recorded', 'A second administrator must verify it.')) && setOpen(false)} />}
      {node}
    </Panel>
  )
}

function AuditTab() {
  const [entity, setEntity] = useState('')
  const q = useGetEmissionAuditQuery({ entity: entity || undefined })
  const rows = q.data?.data
  return (
    <Panel
      title='CO₂ audit log'
      toolbar={
        <SelectFilter<string>
          label='Entity'
          value={entity}
          onChange={setEntity}
          options={['EmissionFactor', 'EmissionCountryPolicy', 'EmissionSource', 'CertificateSalePeriod', 'EmissionTask', 'Site'].map((e) => ({ value: e, label: e }))}
        />
      }
    >
      {q.isError ? (
        <QueryError error={q.error} onRetry={q.refetch} what='audit log' />
      ) : (
        <DataTable
          rows={rows}
          loading={q.isFetching && !rows}
          rowKey={(a) => a.id}
          pageSize={50}
          empty={{ title: 'No entries' }}
          columns={[
            { title: 'When', key: 'w', render: (_, a) => formatDate(a.at) },
            { title: 'Entity', key: 'e', render: (_, a) => <Mono>{`${a.entity} ${a.entityId}`}</Mono> },
            { title: 'Action', key: 'a', render: (_, a) => a.action },
            { title: 'By', key: 'b', render: (_, a) => <Mono>{a.actorId}</Mono> },
            { title: 'Detail', key: 'd', render: (_, a) => (a.detail ? <Mono className='block max-w-[360px] text-[11px]'>{JSON.stringify(a.detail)}</Mono> : '—') },
          ]}
        />
      )}
    </Panel>
  )
}
