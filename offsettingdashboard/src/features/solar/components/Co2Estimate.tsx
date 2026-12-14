import { ExternalLink, Leaf } from 'lucide-react'
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'
import { Card, CardHeader, StatusBadge, useChartTheme } from '../../../design'
import { formatNumber, useI18n } from '../../../i18n'
import type { Co2Block, Co2Factor } from '../api'
import { carriedForwardLines, countryLabel, mainUnavailableReason, factorPeriod, factorsById, factorSource, factorValue, formatCo2, gasLabel } from '../co2'
import { bucketLabel, EnergyRow, Resolution } from '../energy'

/**
 * Estimated CO₂ avoided (design/CO2-TRACKING-DESIGN.md section 9): always
 * marked as an estimate, always with the factor's country, year and source,
 * never with another country's factor. Without a verified factor it says why
 * instead of showing a number.
 */
/** `viewTimezone`: calendar of the rows; a note appears when the CO₂ days use the site's instead. */
export function Co2Estimate({ co2, rows, res, viewTimezone }: { co2: Co2Block; rows: EnergyRow[]; res: Resolution; viewTimezone?: string }) {
  const { t, locale } = useI18n()
  const gas = gasLabel(co2.gas)
  const total = rows.some((r) => r.co2Kg != null) ? rows.reduce((s, r) => s + (r.co2Kg ?? 0), 0) : null
  const missing = mainUnavailableReason(rows)
  const carried = carriedForwardLines(rows, factorsById([{ co2 }]))
  const siteCalendar = co2.timezone && viewTimezone && co2.timezone !== viewTimezone ? co2.timezone : null
  const earlier = rows.some((r) => r.co2AppliedToEarlierYear)

  return (
    <Card className='mb-3 flex min-w-0 flex-col gap-3 p-4' data-testid='co2-estimate'>
      <CardHeader
        title={t('energy.co2.title')}
        subtitle={co2.basis ? t(`energy.co2.basis.${co2.basis}`) : undefined}
        icon={<Leaf size={16} />}
        action={<StatusBadge tone='info'>{t('energy.co2.badge')}</StatusBadge>}
      />

      {!co2.available ? (
        <p role='note' data-testid='co2-unavailable' className='text-[12.5px] leading-relaxed text-fg-2'>
          {t('energy.co2.none')} {co2.unavailableReason && capitalise(t(`energy.co2.reason.${co2.unavailableReason}`))}
        </p>
      ) : (
        <>
          <p className='flex flex-wrap items-baseline gap-x-2'>
            <span className='tabular text-[22px] font-semibold text-fg' data-testid='co2-total'>
              {total == null ? '—' : `${formatCo2(total)} ${gas}`}
            </span>
            <span className='text-[12px] text-muted'>{t('energy.co2.periodTotal')}</span>
          </p>
          {missing.days > 0 && missing.reason && (
            <p role='note' data-testid='co2-partial' className='text-[12px] leading-relaxed text-fg-2'>
              {t('energy.co2.partial', { count: missing.days, reason: t(`energy.co2.reason.${missing.reason}`) })}
            </p>
          )}
          {co2.hasValues && <Co2Bars rows={rows} res={res} gas={gas} />}
        </>
      )}

      {co2.factors.length > 0 && (
        <div className='border-t border-line pt-2'>
          <p className='mb-1 text-[11.5px] font-medium text-fg-2'>{t('energy.co2.factor')}</p>
          <ul className='flex flex-col gap-1' data-testid='co2-sources'>
            {co2.factors.map((f) => (
              <FactorLine key={f.id} f={f} locale={locale} />
            ))}
          </ul>
        </div>
      )}

      {(carried.length > 0 || earlier || co2.mixedGas || co2.mixedMethod || co2.certificateNote || siteCalendar) && (
        <ul className='flex flex-col gap-1 text-[11.5px] leading-relaxed text-fg-2'>
          {carried.map((c) => (
            <li key={c.factor} data-testid='co2-carried'>
              {t('energy.co2.carriedForward', c)}
            </li>
          ))}
          {earlier && <li data-testid='co2-earlier'>{t('energy.co2.earlierYear')}</li>}
          {co2.mixedGas && <li>{t('energy.co2.mixedGas')}</li>}
          {co2.mixedMethod && <li data-testid='co2-mixed-method'>{t('energy.co2.mixedMethod')}</li>}
          {siteCalendar && <li data-testid='co2-site-calendar'>{t('energy.co2.siteCalendar', { zone: siteCalendar })}</li>}
          {co2.certificateNote && <li data-testid='co2-certificate'>{t('energy.co2.certificate')}</li>}
        </ul>
      )}
      {/* The method refers to the basis shown above, so it only appears with a factor. */}
      {co2.factors.length > 0 && (
        <p className='text-[11px] leading-relaxed text-subtle' data-testid='co2-method'>
          {t('energy.co2.method')}
        </p>
      )}
    </Card>
  )
}

function FactorLine({ f, locale }: { f: Co2Factor; locale: string }) {
  const { t } = useI18n()
  const country = countryLabel(f.countryCode, locale) + (f.gridRegion ? ` (${f.gridRegion})` : '')
  return (
    <li className='text-[11.5px] leading-relaxed text-fg-2'>
      <span className='font-medium text-fg'>{t('energy.co2.factorLine', { country, period: factorPeriod(f), value: factorValue(f) })}</span>
      {' · '}
      {t(`energy.co2.status.${f.dataStatus}`)}
      {' · '}
      {factorSource(f)}
      {f.sourceLocator ? `, ${f.sourceLocator}` : ''}{' '}
      <a href={f.sourceUrl} target='_blank' rel='noreferrer noopener' className='inline-flex items-center gap-0.5 text-accent-ink underline-offset-2 hover:underline'>
        {t('energy.co2.openSource')}
        <ExternalLink size={11} aria-hidden />
      </a>
      {f.origin === 'DERIVED' && f.derivation && <span className='block text-muted'>{t('energy.co2.derived', { how: f.derivation })}</span>}
    </li>
  )
}

/** Outlined, dashed bars: visibly different from the measured kWh charts. */
function Co2Bars({ rows, res, gas }: { rows: EnergyRow[]; res: Resolution; gas: string }) {
  const { t } = useI18n()
  const theme = useChartTheme()
  const points = rows.map((r) => ({ label: bucketLabel(r.key, res), key: r.key, co2: r.co2Kg }))
  const tick = { fill: theme.axis, fontSize: 11 }
  return (
    <figure className='h-[160px] min-w-0' aria-label={`${t('energy.co2.title')} (${t('energy.co2.badge')}), kg ${gas}`}>
      <ResponsiveContainer width='100%' height='100%'>
        <BarChart data={points} margin={{ top: 6, right: 4, left: 0, bottom: 0 }} accessibilityLayer>
          <CartesianGrid stroke={theme.grid} strokeDasharray='3 3' vertical={false} />
          <XAxis dataKey='label' tick={tick} tickLine={false} axisLine={false} interval='preserveStartEnd' minTickGap={8} />
          <YAxis tick={tick} tickLine={false} axisLine={false} width={48} tickFormatter={(v: number) => formatNumber(v, { maximumFractionDigits: v >= 100 ? 0 : 1 })} />
          <Tooltip
            cursor={{ fill: theme.cursor, opacity: 0.15 }}
            contentStyle={{ background: theme.tooltipBg, borderColor: theme.tooltipBorder, color: theme.text, fontSize: 11.5 }}
            formatter={(v: number | null) => [v == null ? '—' : `${formatCo2(v)} ${gas}`, t('energy.co2.column')]}
          />
          <Bar dataKey='co2' fill='rgb(var(--c-batt))' fillOpacity={0.08} stroke='rgb(var(--c-batt))' strokeDasharray='3 2' strokeWidth={1.2} radius={[3, 3, 0, 0]} maxBarSize={res === 'day' ? 14 : 36} isAnimationActive={false} />
        </BarChart>
      </ResponsiveContainer>
    </figure>
  )
}

const capitalise = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)
