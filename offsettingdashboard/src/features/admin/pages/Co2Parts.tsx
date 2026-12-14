import { FormEvent, ReactNode, useState } from 'react'
import { Button, Dialog, inputClass, StatusBadge } from '../../../design'
import type { EmissionBasis } from '../../solar/api'
import { FactorInput, PolicyInput, PublisherKind, SalePeriodInput, SourceAccess, SourceInput } from '../co2Api'
import { ACCESS, BASES, DATA_STATUSES, DENOMINATORS, factorProblems, GASES, ORIGINS, PUBLISHER_KINDS, regionProblem } from '../co2Model'
import { FormField } from '../ui'

const list = (s: string) =>
  s
    .split(/[\n,]/)
    .map((x) => x.trim())
    .filter(Boolean)

function Choice<T extends string>({ value, onChange, options, label }: { value: T; onChange: (v: T) => void; options: readonly T[]; label: string }) {
  return (
    <FormField label={label}>
      <select className={inputClass} value={value} onChange={(e) => onChange(e.target.value as T)}>
        {options.map((o) => (
          <option key={o} value={o}>
            {o}
          </option>
        ))}
      </select>
    </FormField>
  )
}

function Check({ checked, onChange, children }: { checked: boolean; onChange: (v: boolean) => void; children: ReactNode }) {
  return (
    <label className='flex items-start gap-2 text-[12.5px] text-fg-2'>
      <input type='checkbox' className='mt-0.5' checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span>{children}</span>
    </label>
  )
}

function FormDialog({ title, description, id, busy, disabled, submit, onClose, onSubmit, children, size = 'md' }: { title: string; description?: string; id: string; busy?: boolean; disabled?: boolean; submit: string; onClose: () => void; onSubmit: () => void; children: ReactNode; size?: 'md' | 'lg' }) {
  const go = (e: FormEvent) => {
    e.preventDefault()
    onSubmit()
  }
  return (
    <Dialog
      open
      size={size}
      onClose={onClose}
      title={title}
      description={description}
      footer={
        <>
          <Button variant='ghost' onClick={onClose}>
            Cancel
          </Button>
          <Button variant='primary' type='submit' form={id} loading={busy} disabled={disabled}>
            {submit}
          </Button>
        </>
      }
    >
      <form id={id} onSubmit={go} className='space-y-3'>
        {children}
      </form>
    </Dialog>
  )
}

/** One required text (verification note, reason, licence review). */
export function TextPrompt({ title, description, label, hint, submit, busy, onClose, onSubmit }: { title: string; description?: string; label: string; hint?: string; submit: string; busy?: boolean; onClose: () => void; onSubmit: (text: string) => void }) {
  const [text, setText] = useState('')
  return (
    <FormDialog title={title} description={description} id='co2-text-prompt' busy={busy} disabled={!text.trim()} submit={submit} onClose={onClose} onSubmit={() => onSubmit(text.trim())}>
      <FormField label={label} hint={hint}>
        <textarea className={`${inputClass} min-h-[96px]`} value={text} onChange={(e) => setText(e.target.value)} maxLength={1000} data-autofocus />
      </FormField>
    </FormDialog>
  )
}

/**
 * Create a draft, edit a draft or propose a correction. Every field the
 * design requires to show a factor (country, year, value as published,
 * source, table/page, licence) is a required input; nothing is assumed.
 */
export function FactorDialog({ title, initial, units, submit, busy, onClose, onSubmit }: { title: string; initial: FactorInput; units: string[]; submit: string; busy?: boolean; onClose: () => void; onSubmit: (v: FactorInput) => void }) {
  const [v, setV] = useState<FactorInput>(initial)
  const set = <K extends keyof FactorInput>(k: K, x: FactorInput[K]) => setV((s) => ({ ...s, [k]: x }))
  const problems = factorProblems(v)
  const clean = (): FactorInput => ({
    ...v,
    gridRegion: v.gridRegion?.trim() ? v.gridRegion.trim().toUpperCase() : null,
    month: v.month || null,
    publishedAt: v.publishedAt || undefined,
    validUntil: v.validUntil || null,
    derivation: v.origin === 'DERIVED' ? v.derivation : undefined,
  })
  return (
    <FormDialog title={title} id='co2-factor' size='lg' busy={busy} disabled={problems.length > 0} submit={submit} onClose={onClose} onSubmit={() => onSubmit(clean())}>
      <div className='grid gap-3 sm:grid-cols-3'>
        <FormField label='Country (ISO-2)'>
          <input className={inputClass} value={v.countryCode} maxLength={2} onChange={(e) => set('countryCode', e.target.value.toUpperCase())} placeholder='DE' />
        </FormField>
        <FormField label='Grid region (optional)'>
          <input className={inputClass} value={v.gridRegion ?? ''} onChange={(e) => set('gridRegion', e.target.value)} placeholder={`${v.countryCode || 'XX'}-NAME`} />
        </FormField>
        <Choice label='Basis' value={v.basis} onChange={(x) => set('basis', x)} options={BASES} />
        <FormField label='Year'>
          <input className={inputClass} type='number' value={v.year} min={1990} max={2100} onChange={(e) => set('year', Number(e.target.value))} />
        </FormField>
        <FormField label='Month (monthly factors only)'>
          <input className={inputClass} type='number' value={v.month ?? ''} min={1} max={12} onChange={(e) => set('month', e.target.value ? Number(e.target.value) : null)} />
        </FormField>
        <Choice label='Data status' value={v.dataStatus} onChange={(x) => set('dataStatus', x)} options={DATA_STATUSES} />
        <FormField label='Value, as published'>
          <input className={inputClass} type='number' step='any' value={v.value} min={0} onChange={(e) => set('value', Number(e.target.value))} />
        </FormField>
        <Choice label='Unit' value={v.unit} onChange={(x) => set('unit', x)} options={units.length ? units : ['g/kWh']} />
        <Choice label='Gas' value={v.gas} onChange={(x) => set('gas', x)} options={GASES} />
        <Choice label='Per kWh of' value={v.denominator} onChange={(x) => set('denominator', x)} options={DENOMINATORS} />
        <Choice label='Origin' value={v.origin} onChange={(x) => set('origin', x)} options={ORIGINS} />
        <Choice label='Publisher kind' value={v.publisherKind} onChange={(x) => set('publisherKind', x)} options={PUBLISHER_KINDS} />
      </div>
      <FormField label='Basis detail (optional)' hint='E.g. "combined margin, 50/50 OM/BM", "location-based, incl. imports".'>
        <input className={inputClass} value={v.basisDetail ?? ''} onChange={(e) => set('basisDetail', e.target.value)} />
      </FormField>
      {v.origin === 'DERIVED' && (
        <FormField label='Derivation' hint='Formula and the published input figures, so a second admin can recompute it.'>
          <textarea className={`${inputClass} min-h-[70px]`} value={v.derivation ?? ''} onChange={(e) => set('derivation', e.target.value)} />
        </FormField>
      )}
      <div className='grid gap-3 sm:grid-cols-2'>
        <FormField label='Publisher'>
          <input className={inputClass} value={v.publisher} onChange={(e) => set('publisher', e.target.value)} placeholder='Umweltbundesamt' />
        </FormField>
        <FormField label='Edition (optional)'>
          <input className={inputClass} value={v.edition ?? ''} onChange={(e) => set('edition', e.target.value)} placeholder='Climate Change 16/2026' />
        </FormField>
      </div>
      <FormField label='Title of the publication'>
        <input className={inputClass} value={v.title} onChange={(e) => set('title', e.target.value)} />
      </FormField>
      <div className='grid gap-3 sm:grid-cols-2'>
        <FormField label='Source URL (https)'>
          <input className={inputClass} value={v.sourceUrl} onChange={(e) => set('sourceUrl', e.target.value)} />
        </FormField>
        <FormField label='Table / page'>
          <input className={inputClass} value={v.sourceLocator} onChange={(e) => set('sourceLocator', e.target.value)} placeholder='Tabelle 1, p. 11' />
        </FormField>
        <FormField label='Published (optional)'>
          <input className={inputClass} type='date' value={v.publishedAt ?? ''} onChange={(e) => set('publishedAt', e.target.value)} />
        </FormField>
        <FormField label='Retrieved'>
          <input className={inputClass} type='date' value={v.retrievedAt} onChange={(e) => set('retrievedAt', e.target.value)} />
        </FormField>
        <FormField label='Valid until (optional)' hint='After this day the factor is no longer used.'>
          <input className={inputClass} type='date' value={v.validUntil ?? ''} onChange={(e) => set('validUntil', e.target.value || null)} />
        </FormField>
      </div>
      <FormField label='Licence / terms' hint='As stated by the publisher; "not stated" if there is none.'>
        <input className={inputClass} value={v.licence} onChange={(e) => set('licence', e.target.value)} />
      </FormField>
      <div className='flex flex-col gap-2'>
        <Check checked={v.includesUpstream} onChange={(x) => set('includesUpstream', x)}>
          Includes upstream (fuel chain) emissions
        </Check>
        <Check checked={v.displayPermitted} onChange={(x) => set('displayPermitted', x)}>
          The licence/terms allow showing this value to customers (otherwise it is never used for estimates)
        </Check>
      </div>
      <FormField label='Note (optional)'>
        <textarea className={`${inputClass} min-h-[56px]`} value={v.note ?? ''} onChange={(e) => set('note', e.target.value)} />
      </FormField>
      {problems.length > 0 && (
        <ul className='list-disc pl-5 text-[12px] text-danger'>
          {problems.map((p) => (
            <li key={p}>{p}</li>
          ))}
        </ul>
      )}
      <p className='rounded-lg border border-line bg-panel-2 px-3 py-2.5 text-[12px] text-fg-2'>Saved as a DRAFT. It is used only after two different administrators have verified it against the source.</p>
    </FormDialog>
  )
}

export function PolicyDialog({ country, busy, onClose, onSubmit }: { country?: string; busy?: boolean; onClose: () => void; onSubmit: (v: PolicyInput) => void }) {
  const [v, setV] = useState({ countryCode: country ?? '', basis: 'GRID_AVERAGE' as EmissionBasis, regionRequired: false, regions: '', maxCarryForwardYears: 2, allowEarlierYears: false, allowDerived: false, ngo: '', proposalNote: '' })
  const set = <K extends keyof typeof v>(k: K, x: (typeof v)[K]) => setV((s) => ({ ...s, [k]: x }))
  const regions = list(v.regions).map((r) => r.toUpperCase())
  const bad = regions.filter((r) => regionProblem(v.countryCode, r))
  const ok = /^[A-Z]{2}$/.test(v.countryCode) && !bad.length && (!v.regionRequired || regions.length > 0) && Number.isInteger(v.maxCarryForwardYears) && v.maxCarryForwardYears >= 0 && v.maxCarryForwardYears <= 2
  return (
    <FormDialog
      title='Propose a country policy'
      id='co2-policy'
      busy={busy}
      disabled={!ok}
      submit='Propose'
      onClose={onClose}
      onSubmit={() =>
        onSubmit({
          countryCode: v.countryCode,
          basis: v.basis,
          regionRequired: v.regionRequired,
          regions,
          maxCarryForwardYears: v.maxCarryForwardYears,
          allowEarlierYears: v.allowEarlierYears,
          allowDerived: v.allowDerived,
          allowedNonGovernmentalSources: list(v.ngo),
          proposalNote: v.proposalNote || undefined,
        })
      }
    >
      <div className='grid gap-3 sm:grid-cols-3'>
        <FormField label='Country (ISO-2)'>
          <input className={inputClass} value={v.countryCode} maxLength={2} onChange={(e) => set('countryCode', e.target.value.toUpperCase())} />
        </FormField>
        <Choice label='Basis' value={v.basis} onChange={(x) => set('basis', x)} options={BASES} />
        <FormField label='Carry forward (years)' hint='How long the latest factor may be used for later years (at most 2).'>
          <input className={inputClass} type='number' min={0} max={2} value={v.maxCarryForwardYears} onChange={(e) => set('maxCarryForwardYears', Number(e.target.value))} />
        </FormField>
      </div>
      <FormField label='Grid regions (optional)' hint={`Comma or line separated, e.g. ${v.countryCode || 'MY'}-SABAH.`}>
        <textarea className={`${inputClass} min-h-[56px]`} value={v.regions} onChange={(e) => set('regions', e.target.value)} />
      </FormField>
      {bad.length > 0 && <p className='text-[12px] text-danger'>Not a region of {v.countryCode || 'the country'}: {bad.join(', ')}</p>}
      <FormField label='Allowed non-governmental publishers (optional)' hint='Exact publisher names, e.g. Ember. Others are never used.'>
        <input className={inputClass} value={v.ngo} onChange={(e) => set('ngo', e.target.value)} />
      </FormField>
      <div className='flex flex-col gap-2'>
        <Check checked={v.regionRequired} onChange={(x) => set('regionRequired', x)}>
          Sites must have a grid region (no national factor for regional grids)
        </Check>
        <Check checked={v.allowEarlierYears} onChange={(x) => set('allowEarlierYears', x)}>
          Use the earliest factor for periods before the first published year (at most 2 years earlier)
        </Check>
        <Check checked={v.allowDerived} onChange={(x) => set('allowDerived', x)}>
          Allow factors derived by CarbonOz from published data
        </Check>
      </div>
      <FormField label='Note (optional)'>
        <textarea className={`${inputClass} min-h-[56px]`} value={v.proposalNote} onChange={(e) => set('proposalNote', e.target.value)} />
      </FormField>
      <p className='rounded-lg border border-line bg-panel-2 px-3 py-2.5 text-[12px] text-fg-2'>The policy becomes active after two different administrators approve it; it then replaces the country’s current policy.</p>
    </FormDialog>
  )
}

export function SourceDialog({ busy, onClose, onSubmit }: { busy?: boolean; onClose: () => void; onSubmit: (v: SourceInput) => void }) {
  const [v, setV] = useState({ name: '', publisher: '', publisherKind: 'GOVERNMENT' as PublisherKind, access: 'WATCH_ONLY' as SourceAccess, urls: '', format: 'csv', mapping: '', countries: '', licence: '', checkEveryHours: 24 })
  const set = <K extends keyof typeof v>(k: K, x: (typeof v)[K]) => setV((s) => ({ ...s, [k]: x }))
  let mapping: Record<string, unknown> | undefined
  let mappingError: string | null = null
  if (v.access === 'DATASET') {
    try {
      mapping = v.mapping.trim() ? (JSON.parse(v.mapping) as Record<string, unknown>) : undefined
      if (!mapping || typeof mapping !== 'object' || Array.isArray(mapping)) mappingError = 'A DATASET source needs a column mapping (JSON object).'
    } catch {
      mappingError = 'The mapping is not valid JSON.'
    }
  }
  const urls = list(v.urls)
  const countries = list(v.countries).map((c) => c.toUpperCase())
  const problems = [
    !v.name.trim() && 'Name is required.',
    !v.publisher.trim() && 'Publisher is required.',
    !v.licence.trim() && 'Licence / terms are required.',
    !urls.length && 'At least one https URL.',
    v.access === 'DATASET' && urls.length !== 1 && 'A DATASET source has exactly one URL.',
    urls.some((u) => !/^https:\/\//i.test(u)) && 'URLs must start with https://.',
    countries.some((c) => !/^[A-Z]{2}$/.test(c)) && 'Countries: two-letter ISO codes.',
    mappingError,
  ].filter((x): x is string => !!x)
  return (
    <FormDialog
      title='Add a monitored source'
      id='co2-source'
      size='lg'
      busy={busy}
      disabled={problems.length > 0}
      submit='Add (disabled)'
      onClose={onClose}
      onSubmit={() =>
        onSubmit({
          name: v.name.trim(),
          publisher: v.publisher.trim(),
          publisherKind: v.publisherKind,
          access: v.access,
          watchUrls: urls,
          format: v.access === 'DATASET' ? v.format : undefined,
          mapping,
          countries,
          licence: v.licence.trim(),
          checkEveryHours: v.checkEveryHours,
        })
      }
    >
      <div className='grid gap-3 sm:grid-cols-2'>
        <FormField label='Name'>
          <input className={inputClass} value={v.name} onChange={(e) => set('name', e.target.value)} />
        </FormField>
        <FormField label='Publisher'>
          <input className={inputClass} value={v.publisher} onChange={(e) => set('publisher', e.target.value)} />
        </FormField>
        <Choice label='Publisher kind' value={v.publisherKind} onChange={(x) => set('publisherKind', x)} options={PUBLISHER_KINDS} />
        <Choice label='Access' value={v.access} onChange={(x) => set('access', x)} options={ACCESS} />
      </div>
      <FormField label={v.access === 'DATASET' ? 'Dataset URL' : 'Pages to watch'} hint='https only. Watched pages only raise a task when they change; values are never read from them.'>
        <textarea className={`${inputClass} min-h-[56px]`} value={v.urls} onChange={(e) => set('urls', e.target.value)} />
      </FormField>
      {v.access === 'DATASET' && (
        <>
          <Choice label='Format' value={v.format} onChange={(x) => set('format', x)} options={['csv', 'xlsx', 'json'] as const} />
          <FormField label='Column mapping (JSON)' hint='columns {country, region?, year, month?, value, unit?}, countryFormat, unit or unitMap, factor {basis, gas, includesUpstream, denominator, dataStatus, title}. See co2/discovery/mapping.ts.'>
            <textarea className={`${inputClass} min-h-[140px] font-mono text-[12px]`} value={v.mapping} onChange={(e) => set('mapping', e.target.value)} />
          </FormField>
        </>
      )}
      <div className='grid gap-3 sm:grid-cols-2'>
        <FormField label='Countries (optional)' hint='ISO-2, comma separated; empty = countries with sites.'>
          <input className={inputClass} value={v.countries} onChange={(e) => set('countries', e.target.value)} />
        </FormField>
        <FormField label='Check every (hours)'>
          <input className={inputClass} type='number' min={6} max={720} value={v.checkEveryHours} onChange={(e) => set('checkEveryHours', Number(e.target.value))} />
        </FormField>
      </div>
      <FormField label='Licence / terms, as published'>
        <input className={inputClass} value={v.licence} onChange={(e) => set('licence', e.target.value)} />
      </FormField>
      {problems.length > 0 && (
        <ul className='list-disc pl-5 text-[12px] text-danger'>
          {problems.map((p) => (
            <li key={p}>{p}</li>
          ))}
        </ul>
      )}
      <p className='rounded-lg border border-line bg-panel-2 px-3 py-2.5 text-[12px] text-fg-2'>
        New sources are disabled. Enabling needs a licence and access-terms review and the approval of two administrators. Imported values are always drafts.
      </p>
    </FormDialog>
  )
}

export function SaleDialog({ siteName, busy, onClose, onSubmit }: { siteName: string; busy?: boolean; onClose: () => void; onSubmit: (v: SalePeriodInput) => void }) {
  const [v, setV] = useState<SalePeriodInput>({ periodFrom: '', periodTo: '', registry: '', deviceRef: '', evidenceRef: '', evidenceFile: '' })
  const set = <K extends keyof SalePeriodInput>(k: K, x: string) => setV((s) => ({ ...s, [k]: x }))
  const ok = !!v.periodFrom && !!v.periodTo && v.periodFrom <= v.periodTo && !!v.registry.trim() && !!v.deviceRef.trim() && !!v.evidenceRef.trim()
  return (
    <FormDialog title='Record certificate sale' description={siteName} id='co2-sale' busy={busy} disabled={!ok} submit='Record' onClose={onClose} onSubmit={() => onSubmit({ ...v, evidenceFile: v.evidenceFile || undefined })}>
      <div className='grid gap-3 sm:grid-cols-2'>
        <FormField label='First day (site calendar)'>
          <input className={inputClass} type='date' value={v.periodFrom} onChange={(e) => set('periodFrom', e.target.value)} />
        </FormField>
        <FormField label='Last day'>
          <input className={inputClass} type='date' value={v.periodTo} onChange={(e) => set('periodTo', e.target.value)} />
        </FormField>
        <FormField label='Registry'>
          <input className={inputClass} value={v.registry} onChange={(e) => set('registry', e.target.value)} placeholder='I-REC via Redex' />
        </FormField>
        <FormField label='Device reference'>
          <input className={inputClass} value={v.deviceRef} onChange={(e) => set('deviceRef', e.target.value)} />
        </FormField>
      </div>
      <FormField label='Evidence reference' hint='Registry statement, transaction id or Redex confirmation.'>
        <input className={inputClass} value={v.evidenceRef} onChange={(e) => set('evidenceRef', e.target.value)} />
      </FormField>
      <FormField label='Evidence file (optional)'>
        <input className={inputClass} value={v.evidenceFile ?? ''} onChange={(e) => set('evidenceFile', e.target.value)} />
      </FormField>
      {v.periodFrom && v.periodTo && v.periodFrom > v.periodTo && <p className='text-[12px] text-danger'>The first day must not be after the last day.</p>}
      <p className='rounded-lg border border-line bg-panel-2 px-3 py-2.5 text-[12px] text-fg-2'>
        Once a second administrator verifies it, the site shows no CO₂ estimate for these days: the CO₂ benefit belongs to the certificate buyer.
      </p>
    </FormDialog>
  )
}

export const Approvals = ({ n, of = 2 }: { n: number; of?: number }) => <StatusBadge tone={n >= of ? 'good' : n ? 'info' : 'neutral'}>{`${n}/${of} admins`}</StatusBadge>
