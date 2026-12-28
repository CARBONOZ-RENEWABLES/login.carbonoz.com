import { Select } from 'antd'
import { Leaf } from 'lucide-react'
import { FormEvent, useMemo, useState } from 'react'
import Notify from '../../../components/common/notification/notification'
import { Button, Dialog, inputClass, LinkButton, StatusBadge } from '../../../design'
import type { SiteRow } from '../api'
import { useGetCo2ReferenceQuery, useUpdateSiteCo2LocationMutation } from '../co2Api'
import { apiError } from '../model'
import { countryName, regionProblem } from '../co2Model'
import { FormField, Mono } from '../ui'

type Co2Site = Pick<SiteRow, 'id' | 'name' | 'countryCode' | 'gridRegion'>

/** Country (ISO 3166-1) and grid region of a site: which emission factors its CO₂ estimate may use. */
export function SiteCo2Location({ site }: { site: Co2Site }) {
  const [editing, setEditing] = useState(false)
  return (
    <div className='flex min-w-[130px] flex-col items-start gap-0.5' data-testid={`site-co2-${site.id}`}>
      {site.countryCode ? (
        <span className='text-fg-2' title={countryName(site.countryCode)}>
          <Mono className='text-fg'>{site.countryCode}</Mono>
          {site.gridRegion && <Mono> · {site.gridRegion}</Mono>}
        </span>
      ) : (
        <StatusBadge tone='warning'>Not set · no CO₂</StatusBadge>
      )}
      <LinkButton onClick={() => setEditing(true)}>{site.countryCode ? 'Change' : 'Set country'}</LinkButton>
      {editing && <EditCo2LocationDialog site={site} onClose={() => setEditing(false)} />}
    </div>
  )
}

function EditCo2LocationDialog({ site, onClose }: { site: Co2Site; onClose: () => void }) {
  const ref = useGetCo2ReferenceQuery()
  const [country, setCountry] = useState(site.countryCode ?? '')
  const [region, setRegion] = useState(site.gridRegion ?? '')
  const [update, { isLoading }] = useUpdateSiteCo2LocationMutation()
  const options = useMemo(() => (ref.data?.data.countries ?? []).map((c) => ({ value: c, label: `${countryName(c)} (${c})` })).sort((a, b) => a.label.localeCompare(b.label)), [ref.data])
  const problem = country ? regionProblem(country, region) : region.trim() ? 'Choose a country first.' : null
  const save = async (e: FormEvent) => {
    e.preventDefault()
    try {
      await update({ siteId: site.id, countryCode: country || null, gridRegion: country && region.trim() ? region.trim().toUpperCase() : null }).unwrap()
      Notify({ message: 'CO₂ country saved', description: country ? `${site.name}: estimates use verified factors of ${countryName(country)} only.` : `${site.name}: no country, CO₂ estimates unavailable.` })
      onClose()
    } catch (err) {
      Notify({ type: 'error', message: 'CO₂ country not saved', description: apiError(err) })
    }
  }
  return (
    <Dialog
      open
      onClose={onClose}
      title='CO₂ country and grid region'
      description={site.name}
      footer={
        <>
          <Button variant='ghost' onClick={onClose}>
            Cancel
          </Button>
          <Button variant='primary' type='submit' form='edit-co2-location' loading={isLoading} disabled={!!problem}>
            <Leaf size={15} /> Save
          </Button>
        </>
      }
    >
      <form id='edit-co2-location' onSubmit={save} className='space-y-4'>
        <FormField label='Country (ISO 3166-1)' hint='Leave empty to remove: CO₂ estimates are then unavailable.'>
          <Select
            showSearch
            allowClear
            className='w-full'
            aria-label='Country'
            value={country || undefined}
            onChange={(v?: string) => setCountry(v ?? '')}
            options={options}
            loading={ref.isLoading}
            optionFilterProp='label'
            placeholder='Choose a country'
          />
        </FormField>
        <FormField label='Grid region (optional)' hint='Only where the country publishes regional factors, e.g. MY-SABAH. Must match a region of the country policy.'>
          <input className={inputClass} value={region} onChange={(e) => setRegion(e.target.value)} placeholder={country ? `${country}-NAME` : 'XX-NAME'} aria-invalid={!!problem} />
        </FormField>
        {problem && <p className='text-[12px] text-danger'>{problem}</p>}
        <p className='rounded-lg border border-line bg-panel-2 px-3 py-2.5 text-[12px] text-fg-2'>
          The CO₂ estimate of this site uses only verified emission factors of this country (and region). It is never filled in with another country’s factor. Changes are recorded in the CO₂ audit log.
        </p>
      </form>
    </Dialog>
  )
}
